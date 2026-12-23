/*!
 * StockMS Cloud — Multi-Tenant Auth, Cloud Sync, Multi-Factory Analytics,
 * First-Time Onboarding, Self-Service Password Management & KosMate Mobile UI
 */
(function () {
    'use strict';

    // =========================================================================
    // 1. CLOUD CONFIGURATION & MULTI-GROUP CONSTANTS (Loaded from group-config.js)
    // =========================================================================
    const EMPTY_GROUP_FALLBACK = {
        groupId: 'default',
        groupName: 'ระบบควบคุมคลังสุรา',
        shortName: 'คลังสุรา',
        storageNamespace: '',
        hashPepper: 'stockms-default',
        defaultFactoryId: 'ms-ssd',
        expectedFactories: 5,
        archiveKeepMonths: 36,
        cloud: {},
        seedUsers: []
    };

    const GROUP_CONFIG = (typeof window !== 'undefined' && window.__STOCKMS_GROUP_CONFIG__ && typeof window.__STOCKMS_GROUP_CONFIG__ === 'object')
        ? window.__STOCKMS_GROUP_CONFIG__
        : EMPTY_GROUP_FALLBACK;

    const GROUP_ID = String(GROUP_CONFIG.groupId || 'default').trim();
    const GROUP_NAME = String(GROUP_CONFIG.groupName || 'ระบบควบคุมคลังสุรา').trim();
    const GROUP_SHORT_NAME = String(GROUP_CONFIG.shortName || GROUP_NAME).trim();
    const GROUP_EXPECTED_FACTORIES = Math.max(1, Number(GROUP_CONFIG.expectedFactories) || 5);
    const DEFAULT_ARCHIVE_KEEP_MONTHS = Math.max(12, Number(GROUP_CONFIG.archiveKeepMonths) || 36);
    const STORAGE_NS_RAW = String(GROUP_CONFIG.storageNamespace || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const STORAGE_NS = STORAGE_NS_RAW ? `${STORAGE_NS_RAW}_` : '';
    const HASH_PEPPER = String(GROUP_CONFIG.hashPepper || 'stockms-default');
    const BROADCAST_CHANNEL_NAME = STORAGE_NS_RAW ? `blending_stock_sync_${STORAGE_NS_RAW}` : 'blending_stock_sync';
    const PRESENCE_HEARTBEAT_MS = 300000; // 5 min (~756 writes/day across 7 accounts in a 5-factory group)
    const PRESENCE_ONLINE_WINDOW_MS = 480000; // 8 min online window

    const GLOBAL_WORKING_OWNER_KEY = 'stockms_global_working_owner_v1';

    function sanitizeCloudErrorMessage(err) {
        const raw = typeof err === 'string' ? err : (err?.message || err?.code || 'เกิดข้อผิดพลาดในการเชื่อมต่อฐานข้อมูลกลาง');
        return String(raw)
            .replace(/Firebase:\s*/gi, '')
            .replace(/Firestore/gi, 'ฐานข้อมูลกลาง')
            .replace(/Firebase/gi, 'ระบบฐานข้อมูลกลาง')
            .replace(/Spark/gi, 'ระบบ')
            .replace(/stockms-[a-z0-9-]+/gi, 'cloud-db')
            .replace(/[a-z0-9-]+\.firebaseapp\.com/gi, 'cloud-auth')
            .replace(/googleapis\.com/gi, 'cloud-api')
            .trim();
    }

    function resolveCloudApiKey() {
        try {
            if (typeof window !== 'undefined' && window.__STOCKMS_CLOUD_API_KEY__) {
                return String(window.__STOCKMS_CLOUD_API_KEY__);
            }
            if (typeof window !== 'undefined' && window.__STOCKMS_FIREBASE_API_KEY__) {
                return String(window.__STOCKMS_FIREBASE_API_KEY__);
            }
            const overrideKey = STORAGE_NS ? `stockms_${STORAGE_NS}cloud_api_key` : 'stockms_cloud_api_key';
            const override = typeof localStorage !== 'undefined' ? localStorage.getItem(overrideKey) : null;
            if (override) return override;
        } catch (e) { }
        const cloud = GROUP_CONFIG.cloud || {};
        if (typeof cloud.apiKey === 'string' && cloud.apiKey.trim()) {
            return cloud.apiKey.trim();
        }
        const cipherBytes = Array.isArray(cloud.apiKeyCipherBytes) ? cloud.apiKeyCipherBytes : [];
        if (!cipherBytes.length) return '';
        const xorKey = Number(cloud.xorKey) || 0x5A;
        return cipherBytes.map(b => String.fromCharCode(b ^ xorKey)).join('');
    }

    const CLOUD_RAW = GROUP_CONFIG.cloud || {};
    const FIREBASE_CONFIG = {
        apiKey: resolveCloudApiKey(),
        authDomain: String(CLOUD_RAW.authDomain || '').trim(),
        projectId: String(CLOUD_RAW.projectId || '').trim(),
        storageBucket: String(CLOUD_RAW.storageBucket || '').trim(),
        messagingSenderId: String(CLOUD_RAW.messagingSenderId || '').trim(),
        appId: String(CLOUD_RAW.appId || '').trim()
    };

    function isCloudConfigured() {
        return Boolean(
            FIREBASE_CONFIG.apiKey
            && FIREBASE_CONFIG.projectId
            && FIREBASE_CONFIG.authDomain
            && !/^REPLACE_WITH_/i.test(FIREBASE_CONFIG.projectId)
            && !/^REPLACE_WITH_/i.test(FIREBASE_CONFIG.apiKey)
        );
    }

    const TENANT_KEYS = [
        'liquor_transactions',
        'tank_config',
        'active_tanks',
        'planning_data',
        'custom_tanks',
        'custom_buildings',
        'custom_degree_groups',
        'global_settings',
        'tank_settings_history',
        'custom_qc_limits',
        'filter_paper_data'
    ];

    const SEED_USERS_SPEC = Array.isArray(GROUP_CONFIG.seedUsers) && GROUP_CONFIG.seedUsers.length
        ? GROUP_CONFIG.seedUsers.map(u => ({
            username: String(u.username || '').trim().toLowerCase(),
            plain: String(u.plain || ''),
            role: ['admin', 'manager', 'factory'].includes(u.role) ? u.role : 'factory',
            displayName: String(u.displayName || u.username || '').trim()
        })).filter(u => u.username)
        : [];

    const DEFAULT_FACTORY_ID = String(
        GROUP_CONFIG.defaultFactoryId
        || SEED_USERS_SPEC.find(u => u.role === 'factory')?.username
        || 'ms-ssd'
    ).trim().toLowerCase();

    // =========================================================================
    // ENVIRONMENT MODE: 'production' (Live Cloud DB)
    // Override with window.__STOCKMS_ENV_MODE__ = 'staging' for local sandbox.
    // =========================================================================
    const STOCKMS_ENV_MODE = (typeof window !== 'undefined' && window.__STOCKMS_ENV_MODE__) || 'production';
    const IS_STAGING = STOCKMS_ENV_MODE === 'staging';
    const nsKey = (base) => (IS_STAGING ? `stockms_${STORAGE_NS}stg_${base}` : `stockms_${STORAGE_NS}${base}`);
    const ADMIN_LAST_FACTORY_KEY = nsKey('admin_last_factory');
    const lastLocalCloudWriteAtByFactory = {};
    const lastAutoSaveAuditAtByFactory = {};
    const STOCKMS_TAB_ID = 'tab_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    function isFrontendPage() {
        try {
            return (typeof window !== 'undefined' && window.__STOCKMS_PAGE_MODE__ === 'frontend')
                || /frontend\.html$/i.test(window.location.pathname || '');
        } catch (e) { return false; }
    }

    const SESSION_STORAGE_KEY = nsKey('session_v2');
    const LOCAL_USERS_KEY = nsKey('local_users_registry_v2');
    const LOCAL_AUDIT_LOGS_KEY = nsKey('audit_logs_v1');
    const LOCAL_SNAPSHOTS_KEY = nsKey('snapshots_v1');
    const PRESENCE_STORAGE_KEY = nsKey('presence_map_v1');
    const WORKING_OWNER_KEY = nsKey('working_owner_v1');
    const SYNC_PULSE_KEY = nsKey('sync_pulse_v1');
    const PASSWORD_KICK_KEY = nsKey('pwd_kick_v1');
    const MAX_LOCAL_AUDIT_LOGS = 160;
    const MAX_MEMORY_SNAPSHOTS = 8;
    const MAX_CLOUD_ROLLBACK_LOGS = 8;
    const TENANT_PREFIX = IS_STAGING ? `stockms_${STORAGE_NS}stg_tenant::` : `stockms_${STORAGE_NS}tenant::`;
    const AUTH_EMAIL_DOMAIN = FIREBASE_CONFIG.authDomain || `${GROUP_ID}.stockms.local`;
    const FULLSCREEN_PREF_KEY = 'stockms_immersive_fullscreen';
    const TX_CHUNK_SIZE = 250;
    const MAX_CHUNK_JSON_BYTES = 260000;
    const MAX_CHUNK_INDEX_EST = 16000;
    const IDB_CACHE_NAME = IS_STAGING ? `stockms_${STORAGE_NS}staging_cache_db_v1` : `stockms_${STORAGE_NS}cache_db_v1`;
    const memoryTenantPayloads = {};
    const memorySnapshotsMap = {};
    const saveQueueByFactory = {};
    const pendingSavePayloadByFactory = {};
    const saveGenerationByFactory = {};
    const lastWrittenChunkHashesByFactory = {};
    const lastWrittenChunkCountByFactory = {};
    const lastWrittenChunkManifestByFactory = {};
    const legacySequentialChunksCountByFactory = {};
    const knownParentDocExistsByFactory = {};
    const lastSyncedCloudUpdatedAtByFactory = {};
    const latestRemoteCloudUpdatedAtByFactory = {};
    const recentLocalWriteTimestampsByFactory = {};
    const autoHealedFactories = new Set();
    let adminCompareCacheRows = null;
    let adminCompareCacheAt = 0;
    let adminCompareStorageSummary = {};
    let adminLogsLastCursorDoc = null;
    let adminLogsHasMore = true;
    let lastCloudSaveError = null;
    let tabActiveFactoryId = null;

    // Role & Access Helpers
    function isAdminSession(s) {
        const sess = s !== undefined ? s : getSession();
        return Boolean(sess && sess.role === 'admin');
    }
    function isPrimaryAdminSession(s) {
        const sess = s !== undefined ? s : getSession();
        return Boolean(sess && sess.role === 'admin' && String(sess.username || '').toLowerCase() === 'admin');
    }
    function isManagerSession(s) {
        const sess = s !== undefined ? s : getSession();
        return Boolean(sess && sess.role === 'manager');
    }
    function isReadOnlySession(s) {
        return isManagerSession(s);
    }
    function canViewAllFactories(s) {
        const sess = s !== undefined ? s : getSession();
        return Boolean(sess && (sess.role === 'admin' || sess.role === 'manager'));
    }
    function notifyReadOnlyBlocked() {
        if (typeof Swal !== 'undefined') {
            Swal.fire({
                toast: true,
                position: 'top-end',
                icon: 'info',
                title: 'บัญชีผู้จัดการมีสิทธิ์ดูข้อมูลอย่างเดียว (Read-Only)',
                showConfirmButton: false,
                timer: 2600
            });
        }
    }

    // =========================================================================
    // 1B. CLOUD DATABASE QUOTA TELEMETRY ENGINE (Admin-Only)
    // =========================================================================
    const QUOTA_STORAGE_KEY = nsKey('quota_telemetry_v1');
    const SPARK_FREE_LIMITS = {
        dailyReads: 50000,
        monthlyReads: 1500000,
        dailyWrites: 20000,
        monthlyWrites: 600000,
        dailyDeletes: 20000,
        monthlyDeletes: 600000,
        dailyEgressBytes: Math.round((10 * 1024 * 1024 * 1024) / 30),
        monthlyEgressBytes: 10 * 1024 * 1024 * 1024, // 10 GiB/month
        storageBytes: 1024 * 1024 * 1024 // 1 GiB total
    };

    function getPacificDateParts(dateObj = new Date()) {
        try {
            const fmt = new Intl.DateTimeFormat('en-CA', {
                timeZone: 'America/Los_Angeles',
                year: 'numeric', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit', hour12: false
            });
            const parts = {};
            fmt.formatToParts(dateObj).forEach(p => { if (p.type !== 'literal') parts[p.type] = p.value; });
            return {
                dayKey: `${parts.year}-${parts.month}-${parts.day}`,
                monthKey: `${parts.year}-${parts.month}`,
                hour: Number(parts.hour) || 0,
                minute: Number(parts.minute) || 0
            };
        } catch (e) {
            // Fallback UTC-8 approximation
            const pt = new Date(dateObj.getTime() - 8 * 3600000);
            return {
                dayKey: pt.toISOString().slice(0, 10),
                monthKey: pt.toISOString().slice(0, 7),
                hour: pt.getUTCHours(),
                minute: pt.getUTCMinutes()
            };
        }
    }

    function getQuotaResetCountdownThai() {
        const pt = getPacificDateParts();
        const minsRemaining = Math.max(1, (24 * 60) - (pt.hour * 60 + pt.minute));
        const h = Math.floor(minsRemaining / 60);
        const m = minsRemaining % 60;
        return `${h} ชม. ${m} นาที (รีเซ็ต 00:00 PT / ~14:00–15:00 น. เวลาไทย)`;
    }

    function readQuotaTelemetry() {
        const pt = getPacificDateParts();
        const freshDay = () => ({ dayKey: pt.dayKey, reads: 0, writes: 0, deletes: 0, egressBytes: 0, cacheHits: 0, cacheSavedReads: 0, cacheSavedBytes: 0 });
        const freshMonth = () => ({ monthKey: pt.monthKey, reads: 0, writes: 0, deletes: 0, egressBytes: 0, cacheHits: 0, cacheSavedReads: 0, cacheSavedBytes: 0 });
        let data = null;
        try { data = JSON.parse(localStorage.getItem(QUOTA_STORAGE_KEY) || 'null'); } catch (e) { }
        if (!data || typeof data !== 'object') {
            data = { daily: freshDay(), monthly: freshMonth(), factoriesStorage: {} };
        }
        if (!data.daily || data.daily.dayKey !== pt.dayKey) data.daily = freshDay();
        if (!data.monthly || data.monthly.monthKey !== pt.monthKey) data.monthly = freshMonth();
        if (!data.factoriesStorage || typeof data.factoriesStorage !== 'object') data.factoriesStorage = {};
        return data;
    }

    function saveQuotaTelemetry(data) {
        try { localStorage.setItem(QUOTA_STORAGE_KEY, JSON.stringify(data)); } catch (e) { }
    }

    function updateQuotaPillUI(explicitData) {
        const data = explicitData || readQuotaTelemetry();
        const maxDailyPct = Math.max(
            (data.daily.reads / SPARK_FREE_LIMITS.dailyReads) * 100,
            (data.daily.writes / SPARK_FREE_LIMITS.dailyWrites) * 100,
            (data.daily.deletes / SPARK_FREE_LIMITS.dailyDeletes) * 100,
            (data.monthly.egressBytes / SPARK_FREE_LIMITS.monthlyEgressBytes) * 100
        );
        const dotCls = maxDailyPct >= 85 ? 'bg-rose-500 animate-ping' : (maxDailyPct >= 60 ? 'bg-amber-500' : 'bg-emerald-500');
        document.querySelectorAll('.stockms-quota-dot').forEach(el => {
            el.className = `stockms-quota-dot w-2 h-2 rounded-full inline-block ${dotCls}`;
        });
        document.querySelectorAll('.stockms-quota-pct-lbl').forEach(el => {
            el.textContent = `${Math.min(999, maxDailyPct).toFixed(1)}%`;
        });
    }

    function trackQuotaOp(delta = {}) {
        const data = readQuotaTelemetry();
        const r = Math.max(0, Number(delta.reads) || 0);
        const w = Math.max(0, Number(delta.writes) || 0);
        const d = Math.max(0, Number(delta.deletes) || 0);
        const eb = Math.max(0, Number(delta.egressBytes) || 0);
        const ch = Math.max(0, Number(delta.cacheHits) || 0);
        const csr = Math.max(0, Number(delta.cacheSavedReads) || 0);
        const csb = Math.max(0, Number(delta.cacheSavedBytes) || 0);
        data.daily.reads += r; data.monthly.reads += r;
        data.daily.writes += w; data.monthly.writes += w;
        data.daily.deletes += d; data.monthly.deletes += d;
        data.daily.egressBytes += eb; data.monthly.egressBytes += eb;
        data.daily.cacheHits += ch; data.monthly.cacheHits += ch;
        data.daily.cacheSavedReads += csr; data.monthly.cacheSavedReads += csr;
        data.daily.cacheSavedBytes += csb; data.monthly.cacheSavedBytes += csb;
        if (delta.factoryStorage && delta.factoryStorage.factoryId) {
            data.factoriesStorage[delta.factoryStorage.factoryId] = {
                ...delta.factoryStorage,
                updatedAt: new Date().toISOString()
            };
        }
        saveQuotaTelemetry(data);
        updateQuotaPillUI(data);
        return data;
    }

    function isQuotaGuardActive() {
        const data = readQuotaTelemetry();
        return (data.daily.reads / SPARK_FREE_LIMITS.dailyReads) >= 0.85
            || (data.daily.writes / SPARK_FREE_LIMITS.dailyWrites) >= 0.85
            || (data.monthly.egressBytes / SPARK_FREE_LIMITS.monthlyEgressBytes) >= 0.85;
    }

    function getQuotaReport(factoryRows) {
        const data = readQuotaTelemetry();
        const mergedStorage = { ...(data.factoriesStorage || {}) };
        if (Array.isArray(factoryRows)) {
            factoryRows.forEach(r => {
                const a = r?.analytics || r;
                if (!a || !a.username) return;
                const estKB = Number(a.estStorageKB) > 0
                    ? Number(a.estStorageKB)
                    : Math.round(((Number(a.txCount) || 0) * 1.45) + 35);
                mergedStorage[a.username] = {
                    factoryId: a.username,
                    factoryName: a.factoryName || a.username,
                    txCount: Number(a.txCount) || 0,
                    liveChunkCount: Number(a.liveChunkCount) || 0,
                    chunkSchema: a.chunkSchema || 'legacy',
                    estBytes: estKB * 1024,
                    estKB
                };
            });
            data.factoriesStorage = mergedStorage;
            saveQuotaTelemetry(data);
        }
        const storageEntries = Object.values(mergedStorage).sort((a, b) => (b.estBytes || 0) - (a.estBytes || 0));
        const totalStorageBytes = storageEntries.reduce((s, x) => s + (Number(x.estBytes) || 0), 0) + (5 * 1024 * 1024); // +5MB users/audit/indexes est
        const pct = (val, lim) => lim > 0 ? Number(((val / lim) * 100).toFixed(2)) : 0;
        return {
            limits: SPARK_FREE_LIMITS,
            daily: data.daily,
            monthly: data.monthly,
            storageEntries,
            totalStorageBytes,
            resetCountdown: getQuotaResetCountdownThai(),
            guardActive: isQuotaGuardActive(),
            pcts: {
                dailyReads: pct(data.daily.reads, SPARK_FREE_LIMITS.dailyReads),
                monthlyReads: pct(data.monthly.reads, SPARK_FREE_LIMITS.monthlyReads),
                dailyWrites: pct(data.daily.writes, SPARK_FREE_LIMITS.dailyWrites),
                monthlyWrites: pct(data.monthly.writes, SPARK_FREE_LIMITS.monthlyWrites),
                dailyDeletes: pct(data.daily.deletes, SPARK_FREE_LIMITS.dailyDeletes),
                monthlyDeletes: pct(data.monthly.deletes, SPARK_FREE_LIMITS.monthlyDeletes),
                dailyEgress: pct(data.daily.egressBytes, SPARK_FREE_LIMITS.dailyEgressBytes),
                monthlyEgress: pct(data.monthly.egressBytes, SPARK_FREE_LIMITS.monthlyEgressBytes),
                storage: pct(totalStorageBytes, SPARK_FREE_LIMITS.storageBytes)
            }
        };
    }

    function resetQuotaCounters() {
        const pt = getPacificDateParts();
        const prev = readQuotaTelemetry();
        saveQuotaTelemetry({
            daily: { dayKey: pt.dayKey, reads: 0, writes: 0, deletes: 0, egressBytes: 0, cacheHits: 0, cacheSavedReads: 0, cacheSavedBytes: 0 },
            monthly: { monthKey: pt.monthKey, reads: 0, writes: 0, deletes: 0, egressBytes: 0, cacheHits: 0, cacheSavedReads: 0, cacheSavedBytes: 0 },
            factoriesStorage: prev.factoriesStorage || {}
        });
        updateQuotaPillUI();
    }

    function withCloudTimeout(promise, ms = 12000, code = 'timeout') {
        let timerId = null;
        return Promise.race([
            promise,
            new Promise((_, reject) => {
                timerId = setTimeout(() => {
                    const err = new Error(`Cloud DB sync timed out (${Math.round(ms / 1000)}s) — อาจเกิดจากข้อจำกัดโควต้าฐานข้อมูลหรือเครือข่ายขัดข้อง`);
                    err.code = code;
                    reject(err);
                }, ms);
            })
        ]).finally(() => { if (timerId) clearTimeout(timerId); });
    }

    function dedupeTransactionsById(txs) {
        if (!Array.isArray(txs) || txs.length <= 1) return Array.isArray(txs) ? txs.filter(Boolean) : [];
        const out = [];
        const indexById = new Map();
        const scoreTx = (tx) => {
            let score = 0;
            if (tx && tx.qcData && typeof tx.qcData === 'object' && Object.keys(tx.qcData).length > 0) score += 4;
            if (tx && tx.feMeta && typeof tx.feMeta === 'object' && Object.keys(tx.feMeta).length > 0) score += 2;
            if (tx && Array.isArray(tx.sourceLayers) && tx.sourceLayers.length > 0) score += 1;
            return score;
        };
        for (let i = 0; i < txs.length; i++) {
            const tx = txs[i];
            if (!tx || typeof tx !== 'object') continue;
            const rawId = tx.id;
            if (rawId === undefined || rawId === null || String(rawId).trim() === '') {
                out.push(tx);
                continue;
            }
            const key = String(rawId);
            if (!indexById.has(key)) {
                indexById.set(key, out.length);
                out.push(tx);
            } else {
                const prevIdx = indexById.get(key);
                const prevTx = out[prevIdx];
                if (scoreTx(tx) > scoreTx(prevTx)) {
                    out[prevIdx] = tx;
                }
            }
        }
        return out;
    }
    window.dedupeTransactionsById = dedupeTransactionsById;

    function mergeConcurrentPayloads(remotePayload, basePayload, localPayload) {
        if (!remotePayload || !basePayload || !localPayload) return localPayload;
        const merged = clonePayloadSnapshot(remotePayload) || JSON.parse(JSON.stringify(remotePayload));
        // 1) Transaction-level 3-way merge (preserves concurrent edits/deletes on different days/tanks!)
        const baseTxs = dedupeTransactionsById(basePayload.liquor_transactions);
        const localTxs = dedupeTransactionsById(localPayload.liquor_transactions);
        const remoteTxs = dedupeTransactionsById(merged.liquor_transactions);
        const baseMap = new Map(baseTxs.map(t => [String(t.id), t]));
        const localMap = new Map(localTxs.map(t => [String(t.id), t]));
        const mergedMap = new Map(remoteTxs.map(t => [String(t.id), t]));

        // Apply deletions made locally (present in base, absent in local)
        baseTxs.forEach(t => {
            const id = String(t.id);
            if (!localMap.has(id)) mergedMap.delete(id);
        });
        // Prevent same-day Frontend commit collisions from doubling a day's transactions
        const localAddedFeDates = new Set();
        localTxs.forEach(t => {
            const id = String(t.id);
            if (!baseMap.has(id) && t.feSource === 'frontend') {
                const ceD = normalizeDateBE(t.date).slice(0, 10);
                if (ceD) localAddedFeDates.add(ceD);
            }
        });
        if (localAddedFeDates.size > 0) {
            Array.from(mergedMap.entries()).forEach(([id, rt]) => {
                if (!baseMap.has(id) && rt && rt.feSource === 'frontend') {
                    const ceD = normalizeDateBE(rt.date).slice(0, 10);
                    if (ceD && localAddedFeDates.has(ceD)) mergedMap.delete(id);
                }
            });
        }
        // Apply additions & modifications made locally
        localTxs.forEach(t => {
            const id = String(t.id);
            const old = baseMap.get(id);
            if (!old || JSON.stringify(old) !== JSON.stringify(t)) {
                mergedMap.set(id, JSON.parse(JSON.stringify(t)));
            }
        });
        merged.liquor_transactions = Array.from(mergedMap.values());

        // 2) Frontend day-level 3-way merge (planning_data.frontendMeta.days)
        const baseDays = basePayload.planning_data?.frontendMeta?.days || {};
        const localDays = localPayload.planning_data?.frontendMeta?.days || {};
        if (!merged.planning_data || typeof merged.planning_data !== 'object') merged.planning_data = {};
        if (!merged.planning_data.frontendMeta || typeof merged.planning_data.frontendMeta !== 'object') {
            merged.planning_data.frontendMeta = { version: 1, days: {} };
        }
        const mergedDays = { ...(merged.planning_data.frontendMeta.days || {}) };
        Object.keys(baseDays).forEach(dk => {
            if (!(dk in localDays)) delete mergedDays[dk];
        });
        Object.keys(localDays).forEach(dk => {
            if (!(dk in baseDays) || JSON.stringify(baseDays[dk]) !== JSON.stringify(localDays[dk])) {
                mergedDays[dk] = JSON.parse(JSON.stringify(localDays[dk]));
            }
        });
        merged.planning_data.frontendMeta.days = mergedDays;
        if (localPayload.planning_data?.frontendMeta?.activeDate !== basePayload.planning_data?.frontendMeta?.activeDate) {
            merged.planning_data.frontendMeta.activeDate = localPayload.planning_data?.frontendMeta?.activeDate || null;
        }

        // 3) Tank-config key-level 3-way merge
        const baseTc = basePayload.tank_config || {};
        const localTc = localPayload.tank_config || {};
        const mergedTc = { ...(merged.tank_config || {}) };
        Object.keys(baseTc).forEach(k => { if (!(k in localTc)) delete mergedTc[k]; });
        Object.keys(localTc).forEach(k => {
            if (JSON.stringify(baseTc[k]) !== JSON.stringify(localTc[k])) {
                mergedTc[k] = JSON.parse(JSON.stringify(localTc[k]));
            }
        });
        merged.tank_config = mergedTc;

        // 4) Other settings: apply local change only if local actually modified that section
        ['active_tanks', 'custom_tanks', 'custom_buildings', 'custom_degree_groups', 'global_settings', 'custom_qc_limits', 'filter_paper_data', 'tank_settings_history'].forEach(k => {
            if (JSON.stringify(basePayload[k] ?? null) !== JSON.stringify(localPayload[k] ?? null)) {
                merged[k] = JSON.parse(JSON.stringify(localPayload[k]));
            }
        });

        merged.initialized = true;
        merged.updatedAt = new Date().toISOString();
        return merged;
    }

    function fastChunkHash(slice) {
        let str = '';
        try { str = JSON.stringify(slice) || '[]'; } catch (e) { str = '[]'; }
        let h1 = 2166136261;
        let h2 = 5381;
        for (let i = 0; i < str.length; i++) {
            const c = str.charCodeAt(i);
            h1 ^= c;
            h1 = Math.imul(h1, 16777619);
            h2 = ((h2 << 5) + h2) ^ c;
        }
        return `${str.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
    }

    function estimateFirestoreNodeMetrics(val) {
        let maps = 0, props = 0, arrItems = 0;
        const stack = [val];
        while (stack.length) {
            const cur = stack.pop();
            if (!cur || typeof cur !== 'object') continue;
            if (Array.isArray(cur)) {
                arrItems += cur.length;
                for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
            } else {
                maps++;
                const keys = Object.keys(cur);
                props += keys.length;
                for (let i = 0; i < keys.length; i++) stack.push(cur[keys[i]]);
            }
        }
        return 2 * (maps + props + arrItems);
    }

    function splitTransactionsIntoSafeChunks(txs) {
        const list = Array.isArray(txs) ? txs : [];
        if (list.length === 0) return [[]];
        const chunks = [];
        let cur = [];
        let curBytes = 0;
        let curIdx = 0;
        for (let i = 0; i < list.length; i++) {
            const tx = list[i];
            let txJson = '';
            try { txJson = JSON.stringify(tx) || '{}'; } catch (e) { txJson = '{}'; }
            const txBytes = txJson.length * 2;
            const txIdx = estimateFirestoreNodeMetrics(tx);
            if (cur.length > 0 && (cur.length >= TX_CHUNK_SIZE || (curBytes + txBytes) > MAX_CHUNK_JSON_BYTES || (curIdx + txIdx) > MAX_CHUNK_INDEX_EST)) {
                chunks.push(cur);
                cur = [];
                curBytes = 0;
                curIdx = 0;
            }
            cur.push(tx);
            curBytes += txBytes;
            curIdx += txIdx;
        }
        if (cur.length > 0) chunks.push(cur);
        return chunks;
    }

    // =========================================================================
    // ADR-002: MONTHLY CHUNK PARTITIONING (chunk_YYYY-MM, chunkIndex <= 10000)
    // =========================================================================
    function extractCeMonthKeyFromTx(tx) {
        const raw = String(tx?.date || '').trim();
        if (!raw) return 'legacy';
        const dPart = raw.includes('T') ? raw.slice(0, 10) : raw.split(' ')[0];
        let y = 0, m = 0;
        const isoMatch = dPart.match(/^(\d{4})-(\d{1,2})/);
        if (isoMatch) {
            y = parseInt(isoMatch[1], 10);
            m = parseInt(isoMatch[2], 10);
        } else {
            const slashMatch = dPart.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
            if (slashMatch) {
                y = parseInt(slashMatch[3], 10);
                m = parseInt(slashMatch[2], 10);
            }
        }
        if (y > 2400) y -= 543;
        if (y >= 2000 && y <= 2082 && m >= 1 && m <= 12) {
            return `${y}-${String(m).padStart(2, '0')}`;
        }
        return 'legacy';
    }

    function computeMonthlyChunkIndex(monthKey, partIdx = 0) {
        if (!monthKey || monthKey === 'legacy') return Math.max(0, Math.min(9, Number(partIdx) || 0));
        const parts = String(monthKey).split('-');
        const y = parseInt(parts[0], 10) || 2025;
        const m = parseInt(parts[1], 10) || 1;
        // Deterministic integer in [0..10000] compatible with firestore.rules isValidChunk (2000-2082, up to 10 parts/month)
        return Math.max(10, Math.min(10000, ((y - 2000) * 120) + ((m - 1) * 10) + Math.min(9, Number(partIdx) || 0)));
    }

    function splitTransactionsIntoMonthlyChunks(txs) {
        const list = dedupeTransactionsById(txs);
        if (list.length === 0) {
            const emptyHash = fastChunkHash([]);
            return [{ chunkId: 'chunk_legacy', chunkIndex: 0, monthKey: 'legacy', transactions: [], hash: emptyHash, estBytes: 2 }];
        }
        const byMonth = new Map();
        for (let i = 0; i < list.length; i++) {
            const tx = list[i];
            const mk = extractCeMonthKeyFromTx(tx);
            if (!byMonth.has(mk)) byMonth.set(mk, []);
            byMonth.get(mk).push(tx);
        }
        const sortedMonths = Array.from(byMonth.keys()).sort((a, b) => {
            if (a === 'legacy') return -1;
            if (b === 'legacy') return 1;
            return a.localeCompare(b);
        });
        const out = [];
        sortedMonths.forEach((mk) => {
            const monthTxs = byMonth.get(mk);
            const parts = splitTransactionsIntoSafeChunks(monthTxs);
            parts.forEach((slice, pIdx) => {
                const cleanSlice = JSON.parse(JSON.stringify(slice));
                const chunkId = pIdx === 0 ? `chunk_${mk}` : `chunk_${mk}_p${pIdx + 1}`;
                const chunkIndex = computeMonthlyChunkIndex(mk, pIdx);
                const hash = fastChunkHash(cleanSlice);
                const estBytes = Number(hash.split(':')[0]) || 2;
                out.push({ chunkId, chunkIndex, monthKey: mk, transactions: cleanSlice, hash, estBytes });
            });
        });
        return out;
    }

    async function runInWaves(items, concurrency, workerFn) {
        const results = new Array(items.length);
        const step = Math.max(1, Number(concurrency) || 5);
        for (let i = 0; i < items.length; i += step) {
            const slice = items.slice(i, i + step);
            const batchRes = await Promise.all(slice.map((item, offset) => workerFn(item, i + offset)));
            for (let j = 0; j < batchRes.length; j++) {
                results[i + j] = batchRes[j];
            }
        }
        return results;
    }

    // Default Tank & Building Definitions (Unified across index.html & dashboard.html)
    const UNIFIED_DEFAULT_BUILDINGS = {
        "Building_High": { name: "โรงบ่ม (70 ดีกรี)", type: "High" },
        "Building_111": { name: "อาคาร 111 (40 ดีกรี)", type: "40Deg" },
        "Building_110": { name: "อาคาร 110 (70 ดีกรี, 40 ดีกรี)", type: "High" }
    };

    const UNIFIED_DEFAULT_TANKS = [
        ...Array.from({ length: 14 }, (_, i) => ({ id: `${i + 1}/111`, b: "Building_111", cap: 112000, zone: "40Deg Zone 1", type: "40Deg" })),
        { id: "2319", b: "Building_111", cap: 16000, zone: "40Deg Zone 1", type: "40Deg" },
        { id: "ถังปรุงสุรา 1", b: "Building_110", cap: 50000, zone: "40Deg Zone 1", type: "40Deg" },
        { id: "ถังปรุงสุรา 2", b: "Building_110", cap: 50000, zone: "40Deg Zone 1", type: "40Deg" },
        { id: "2009", b: "Building_110", cap: 161000, zone: "High Zone 1", type: "High" },
        { id: "2010", b: "Building_110", cap: 161000, zone: "High Zone 1", type: "High" },
        { id: "2011", b: "Building_110", cap: 161000, zone: "High Zone 1", type: "High" },
        { id: "2012", b: "Building_110", cap: 161000, zone: "High Zone 1", type: "High" },
        { id: "2013", b: "Building_110", cap: 161000, zone: "High Zone 1", type: "High" },
        ...Array.from({ length: 8 }, (_, i) => ({ id: `${i + 1}/110`, b: "Building_110", cap: 161000, zone: "High Zone 2", type: "High" })),
        ...Array.from({ length: 6 }, (_, i) => ({ id: `550/${i + 1}`, b: "Building_High", cap: 513000, zone: "High Zone 3", type: "High" })),
        ...Array.from({ length: 18 }, (_, i) => ({ id: `640/${i + 1}`, b: "Building_High", cap: 614000, zone: "High Zone 4", type: "High" })),
        ...Array.from({ length: 4 }, (_, i) => ({ id: `245/${i + 1}`, b: "Building_High", cap: 221000, zone: "High Zone 5", type: "High" }))
    ];

    // Unified Dynamic Degree Groups / Liquor Categories Engine
    const DEFAULT_DEGREE_GROUPS = [
        { id: 'High', degreeKey: '70', name: 'สุราขาวดีกรีสูง 70° (โรงบ่ม)', shortName: 'โรงบ่ม 70°', category: 'raw', color: '#10b981', agingDays: 14, isSystem: true },
        { id: '40Deg', degreeKey: '40', name: 'น้ำสุรา 40° (บรรจุ/ปรุง)', shortName: 'น้ำสุรา 40°', category: 'finished', color: '#f59e0b', agingDays: 7, isSystem: true },
        { id: '35Deg', degreeKey: '35', name: 'น้ำสุรา 35°', shortName: 'น้ำสุรา 35°', category: 'finished', color: '#3b82f6', agingDays: 7, isSystem: false },
        { id: '30Deg', degreeKey: '30', name: 'น้ำสุรา 30°', shortName: 'น้ำสุรา 30°', category: 'finished', color: '#8b5cf6', agingDays: 7, isSystem: false },
        { id: '28Deg', degreeKey: '28', name: 'น้ำสุรา 28°', shortName: 'น้ำสุรา 28°', category: 'finished', color: '#ec4899', agingDays: 7, isSystem: false }
    ];

    function normalizeDateBE(dateStr) {
        const s = String(dateStr || '').trim();
        if (!s) return '';
        const m = s.match(/^(\d{4})([-/].*)$/);
        if (m) {
            const y = parseInt(m[1], 10);
            if (y >= 2400) return String(y - 543) + m[2];
        }
        return s;
    }
    window.normalizeDateBE = normalizeDateBE;

    function hexToRgba(hex, alpha = 1) {
        const clean = String(hex || '').trim().replace('#', '');
        if (!/^[0-9a-fA-F]{6}$/.test(clean)) return `rgba(100, 116, 139, ${alpha})`;
        const r = parseInt(clean.slice(0, 2), 16);
        const g = parseInt(clean.slice(2, 4), 16);
        const b = parseInt(clean.slice(4, 6), 16);
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }

    function normalizeDegreeGroups(raw) {
        if (!Array.isArray(raw) || raw.length === 0) {
            return JSON.parse(JSON.stringify(DEFAULT_DEGREE_GROUPS));
        }
        const seenIds = new Set();
        const out = [];
        raw.forEach((item, idx) => {
            if (!item || typeof item !== 'object') return;
            const rawId = String(item.id || item.type || '').trim();
            const rawDeg = String(item.degreeKey || item.degree || rawId.replace(/Deg$/i, '') || '').trim();
            const degreeKey = rawDeg || (rawId === 'High' ? '70' : `G${idx + 1}`);
            const id = rawId || (degreeKey === '70' ? 'High' : `${degreeKey}Deg`);
            if (!id || seenIds.has(id)) return;
            seenIds.add(id);
            const category = item.category === 'raw' || id === 'High' ? 'raw' : 'finished';
            const rawColor = String(item.color || '').trim();
            const color = /^#[0-9a-fA-F]{6}$/.test(rawColor)
                ? rawColor
                : (category === 'raw' ? '#10b981' : '#f59e0b');
            const name = String(item.name || `น้ำสุรา ${degreeKey}`).trim() || `น้ำสุรา ${degreeKey}`;
            const shortName = String(item.shortName || `${degreeKey}${/^\d+(\.\d+)?$/.test(degreeKey) ? '°' : ''}`).trim() || name;
            const agingDays = Math.max(0, Math.min(3650, Math.round(Number(item.agingDays !== undefined ? item.agingDays : (category === 'raw' ? 14 : 7)) || 0)));
            out.push({
                id,
                degreeKey,
                name,
                shortName,
                category,
                color,
                agingDays,
                isSystem: !!item.isSystem
            });
        });
        return out.length > 0 ? out : JSON.parse(JSON.stringify(DEFAULT_DEGREE_GROUPS));
    }

    function isDefaultBlendingTankGlobal(tankId) {
        if (!tankId) return false;
        if (typeof tankId === 'object' && tankId !== null) tankId = tankId.id || tankId.name || '';
        const str = String(tankId).trim();
        return str === 'ถังปรุงสุรา 1' || str === 'ถังปรุงสุรา 2' ||
            str === 'ถังปรุงสุรา1' || str === 'ถังปรุงสุรา2' ||
            str.startsWith('ถังปรุงสุรา') || str.startsWith('ถังปรุง') || str.includes('ปรุงสุรา') || str.includes('ถังปรุง');
    }

    const StockMSDegreeGroupsEngine = {
        getDefaults: () => JSON.parse(JSON.stringify(DEFAULT_DEGREE_GROUPS)),
        normalize: normalizeDegreeGroups,
        hexToRgba,
        getAll: (explicitGroups) => {
            if (Array.isArray(explicitGroups) && explicitGroups.length > 0) return normalizeDegreeGroups(explicitGroups);
            try {
                const raw = localStorage.getItem('custom_degree_groups');
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (Array.isArray(parsed) && parsed.length > 0) return normalizeDegreeGroups(parsed);
                }
            } catch (e) { }
            return JSON.parse(JSON.stringify(DEFAULT_DEGREE_GROUPS));
        },
        saveAll: (groups) => {
            if (isReadOnlySession()) { notifyReadOnlyBlocked(); return StockMSDegreeGroupsEngine.getAll(); }
            const normalized = normalizeDegreeGroups(groups);
            try { localStorage.setItem('custom_degree_groups', JSON.stringify(normalized)); } catch (e) { }
            const fId = getActiveFactoryId();
            if (fId) {
                const payload = readWorkingPayload(fId);
                payload.custom_degree_groups = normalized;
                payload.initialized = true;
                payload.updatedAt = new Date().toISOString();
                writeTenantLocalPayload(fId, payload);
                scheduleCloudSync();
            }
            return normalized;
        },
        setList: (groups, opts = {}) => {
            if (isReadOnlySession()) { notifyReadOnlyBlocked(); return StockMSDegreeGroupsEngine.getAll(); }
            const normalized = normalizeDegreeGroups(groups);
            try { localStorage.setItem('custom_degree_groups', JSON.stringify(normalized)); } catch (e) { }
            const fId = getActiveFactoryId();
            if (fId) {
                const payload = readWorkingPayload(fId);
                payload.custom_degree_groups = normalized;
                payload.initialized = true;
                payload.updatedAt = new Date().toISOString();
                writeTenantLocalPayload(fId, payload);
                if (!opts?.silent) scheduleCloudSync();
            }
            return normalized;
        },
        getByIdOrDegree: (idOrDeg, explicitGroups) => {
            const groups = StockMSDegreeGroupsEngine.getAll(explicitGroups);
            const s = String(idOrDeg || '').trim();
            if (!s) return groups[0];
            const found = groups.find(g =>
                g.id === s ||
                g.degreeKey === s ||
                `${g.degreeKey}Deg` === s ||
                (s === 'High' && g.degreeKey === '70') ||
                (s === '70' && g.id === 'High') ||
                g.id === s.replace(/°$/, 'Deg') ||
                g.degreeKey === s.replace(/Deg$/i, '').replace(/°$/, '')
            );
            if (found) return found;
            const cleanDeg = s.replace(/Deg$/i, '').replace(/°$/, '');
            return {
                id: s.endsWith('Deg') || s === 'High' ? s : `${cleanDeg}Deg`,
                degreeKey: cleanDeg || s,
                name: `น้ำสุรา ${cleanDeg || s}`,
                shortName: /^\d+(\.\d+)?$/.test(cleanDeg) ? `${cleanDeg}°` : (cleanDeg || s),
                category: 'finished',
                color: '#64748b',
                agingDays: 7,
                isSystem: false,
                isSynthetic: true
            };
        },
        isRawCategory: (typeOrDeg, explicitGroups) => {
            const g = StockMSDegreeGroupsEngine.getByIdOrDegree(typeOrDeg, explicitGroups);
            return g ? g.category === 'raw' : false;
        },
        resolveTankGroup: (tankDef, buildings, explicitGroups) => {
            const groups = StockMSDegreeGroupsEngine.getAll(explicitGroups);
            const rawType = tankDef?.type || (buildings && tankDef?.b && buildings[tankDef.b] ? buildings[tankDef.b].type : 'High');
            return StockMSDegreeGroupsEngine.getByIdOrDegree(rawType, groups);
        },
        resolveTxDegreeKey: (tx, tankDefs, buildings, explicitGroups) => {
            if (!tx) return '40';
            if (tx.targetDegree !== undefined && tx.targetDegree !== null && String(tx.targetDegree).trim() !== '') {
                return String(tx.targetDegree).trim();
            }
            if (isDefaultBlendingTankGlobal(tx.tankId)) return '40';
            const def = Array.isArray(tankDefs) ? tankDefs.find(t => t.id === tx.tankId) : null;
            if (def) return StockMSDegreeGroupsEngine.resolveTankGroup(def, buildings, explicitGroups).degreeKey;
            const tId = String(tx.tankId || '');
            if (tId.includes('/111') || tId.startsWith('23')) return '40';
            return '70';
        },
        isTankIncludedInCapacity: (tankDef, tankConfig, globalSettings) => {
            if (!tankDef || !tankDef.id) return false;
            const cfg = tankConfig || {};
            const tc = cfg[tankDef.id] || {};
            const st = tc.status;
            if (st === 'bonded' || st === 'repair') return false;
            if (tc.includeInCap === true) return true;
            if (tc.includeInCap === false) return false;
            if (isDefaultBlendingTankGlobal(tankDef.id) || tankDef.isAutoBottlingBuffer) return false;
            return true;
        },
        hasExplicitCapacityChecklist: (tankDefs, tankConfig, globalSettings) => {
            if (globalSettings && globalSettings.useCapacityChecklist === true) return true;
            const cfg = tankConfig || {};
            const defs = Array.isArray(tankDefs) ? tankDefs : [];
            return defs.some(t => t && t.id && cfg[t.id] && typeof cfg[t.id].includeInCap === 'boolean');
        },
        getGroupCapacity: (group, globalSettings, tankDefs, tankConfig, buildings, explicitGroups) => {
            const gs = globalSettings || {};
            const deg = String(group?.degreeKey || '40');
            const defs = Array.isArray(tankDefs) ? tankDefs : [];
            const cfg = tankConfig || {};
            const groups = StockMSDegreeGroupsEngine.getAll(explicitGroups);
            const useChecklist = StockMSDegreeGroupsEngine.hasExplicitCapacityChecklist(defs, cfg, gs);
            let directSum = 0;
            let directTankCount = 0;
            let finishedPoolSum = 0;
            let excludedDirectSum = 0;
            let excludedFinishedSum = 0;
            defs.forEach(t => {
                const tg = StockMSDegreeGroupsEngine.resolveTankGroup(t, buildings, groups);
                const cap = Number(t.cap) || 0;
                const isDirect = tg.id === group.id || tg.degreeKey === deg;
                const isFinished = tg.category !== 'raw';
                const included = StockMSDegreeGroupsEngine.isTankIncludedInCapacity(t, cfg, gs);
                if (isDirect && !isDefaultBlendingTankGlobal(t.id) && !t.isAutoBottlingBuffer) directTankCount++;
                if (!included) {
                    if (!isDefaultBlendingTankGlobal(t.id) && !t.isAutoBottlingBuffer) {
                        if (isDirect) excludedDirectSum += cap;
                        if (isFinished) excludedFinishedSum += cap;
                    }
                    return;
                }
                if (isDirect) directSum += cap;
                if (isFinished) finishedPoolSum += cap;
            });
            if (useChecklist) {
                if (directTankCount > 0 || directSum > 0) return directSum;
                if (group.category === 'finished' && ['40', '35', '30', '28'].includes(deg)) return finishedPoolSum;
                return 0;
            }
            const grossDirectSum = directSum + excludedDirectSum;
            const grossFinishedSum = finishedPoolSum + excludedFinishedSum;
            const resolveManualCap = (manualVal, grossSum, exclSum) => {
                if (!(manualVal > 0)) return 0;
                // Only deduct excluded (bonded/repair) tanks if manualVal was stored as GROSS capacity (not already net usable)
                if (exclSum > 0 && grossSum > 0 && manualVal >= grossSum - 1000) {
                    return Math.max(0, manualVal - exclSum);
                }
                return manualVal;
            };
            const effGross = excludedDirectSum > 0 ? grossDirectSum : (group.category === 'finished' ? grossFinishedSum : 0);
            const effExcl = excludedDirectSum > 0 ? excludedDirectSum : (group.category === 'finished' ? excludedFinishedSum : 0);
            const byDegVal = Number(gs.capByDegree?.[deg]);
            if (byDegVal > 0) return resolveManualCap(byDegVal, effGross, effExcl);
            const legacyKey = `cap${deg}`;
            if (Number(gs[legacyKey]) > 0) return resolveManualCap(Number(gs[legacyKey]), effGross, effExcl);
            if (directSum > 0) return directSum;
            if (group.category === 'finished' && Number(gs.cap40) > 0 && ['40', '35', '30', '28'].includes(deg)) return resolveManualCap(Number(gs.cap40), grossFinishedSum, excludedFinishedSum);
            if (group.category === 'finished' && ['40', '35', '30', '28'].includes(deg)) return finishedPoolSum;
            return 0;
        },
        getGroupPlanning: (group, planningData) => {
            const pd = planningData || {};
            const deg = String(group?.degreeKey || '40');
            let usage = Number(pd.usageByDegree?.[deg]);
            if (!(usage >= 0)) {
                if (deg === '70' || group?.category === 'raw') usage = Number(pd.highUsage) || 0;
                else usage = Number(pd[`deg${deg}Usage`]) || 0;
            }
            let supply = Number(pd.supplyByDegree?.[deg]);
            if (!(supply >= 0)) {
                supply = (deg === '70' || group?.category === 'raw') ? (Number(pd.highSupply) || 0) : 0;
            }
            return { usage: Math.max(0, usage || 0), supply: Math.max(0, supply || 0) };
        },
        computeDegreeVisibility: (txs, tankStates, tankDefs, buildings, tankConfig, explicitGroups, globalSettings) => {
            const groups = StockMSDegreeGroupsEngine.getAll(explicitGroups);
            const defs = Array.isArray(tankDefs) ? tankDefs : [];
            const cfg = tankConfig || {};
            let gs = globalSettings;
            if (!gs) {
                try { gs = JSON.parse(localStorage.getItem('global_settings') || '{}'); } catch (e) { gs = {}; }
            }
            const states = tankStates || {};
            const map = new Map();
            const ensureEntry = (g) => {
                if (!map.has(g.degreeKey)) {
                    map.set(g.degreeKey, { group: g, currentVol: 0, hasTx: false, txCount: 0, isVisible: false });
                }
                return map.get(g.degreeKey);
            };
            groups.forEach(ensureEntry);

            Object.entries(states).forEach(([id, tank]) => {
                const st = cfg[id]?.status;
                if (st === 'bonded' || st === 'repair') return;
                if (cfg[id]?.includeInCap === false) return;
                if (isDefaultBlendingTankGlobal(id) && cfg[id]?.includeInCap !== true) return;
                const def = defs.find(t => t.id === id);
                if (def && !StockMSDegreeGroupsEngine.isTankIncludedInCapacity(def, cfg, gs)) return;
                const layers = Array.isArray(tank.layers) ? tank.layers : [];
                const lastLayer = layers[layers.length - 1];
                const defaultGroup = def ? StockMSDegreeGroupsEngine.resolveTankGroup(def, buildings, groups) : StockMSDegreeGroupsEngine.getByIdOrDegree('High', groups);
                const deg = lastLayer?.targetDegree ? String(lastLayer.targetDegree).trim() : defaultGroup.degreeKey;
                const g = StockMSDegreeGroupsEngine.getByIdOrDegree(deg, groups);
                const entry = ensureEntry(g);
                const vol = Number(tank.currentVolume !== undefined ? tank.currentVolume : tank.vol) || 0;
                entry.currentVol += vol;
            });

            (Array.isArray(txs) ? txs : []).forEach(tx => {
                if (!tx) return;
                const deg = StockMSDegreeGroupsEngine.resolveTxDegreeKey(tx, defs, buildings, groups);
                const g = StockMSDegreeGroupsEngine.getByIdOrDegree(deg, groups);
                const entry = ensureEntry(g);
                entry.hasTx = true;
                entry.txCount += 1;
            });

            return Array.from(map.values()).map(item => ({
                ...item,
                currentVol: Math.max(0, Number(item.currentVol) || 0),
                isVisible: (item.currentVol > 0.0001) || item.hasTx
            }));
        }
    };
    window.StockMSDegreeGroups = StockMSDegreeGroupsEngine;

    // =========================================================================
    // 1C. UNIFIED FIFO AGING & RETROSPECTIVE LINEAGE ENGINE (StockMSAging)
    // =========================================================================
    const StockMSAgingEngine = (function () {
        const THAI_MONTHS_SHORT = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
        const pad2 = (n) => String(Math.max(0, Number(n) || 0)).padStart(2, '0');
        const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;

        function normCeDate(dateStr) {
            const s = normalizeDateBE(dateStr).slice(0, 10);
            return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
        }

        function parseCeMidnightMs(ceDate) {
            const c = normCeDate(ceDate);
            if (!c) return NaN;
            const [y, m, d] = c.split('-').map(Number);
            return Date.UTC(y, m - 1, d);
        }

        function formatDateTH(ceDate) {
            const c = normCeDate(ceDate);
            if (!c) return { ceDate: '', beDate: '', shortTH: '-', fullTH: '-', repCode: '-' };
            const [y, m, d] = c.split('-').map(Number);
            const beY = y + 543;
            const yy2 = String(beY).slice(-2);
            return {
                ceDate: c,
                beDate: `${beY}-${pad2(m)}-${pad2(d)}`,
                shortTH: `${pad2(d)}/${pad2(m)}/${yy2}`,
                fullTH: `${d} ${THAI_MONTHS_SHORT[m - 1] || pad2(m)} ${beY}`,
                repCode: `${pad2(d)}${pad2(m)}${yy2}`
            };
        }

        function diffDaysBetween(fromCeDate, toCeDate) {
            const fMs = parseCeMidnightMs(fromCeDate);
            const tMs = toCeDate ? parseCeMidnightMs(toCeDate) : (() => {
                const now = new Date();
                return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
            })();
            if (!Number.isFinite(fMs) || !Number.isFinite(tMs)) return null;
            return Math.max(0, Math.floor((tMs - fMs) / 86400000));
        }

        function computeRepresentativeAging(layers, refCeDate) {
            const arr = (Array.isArray(layers) ? layers : []).filter(l => (parseFloat(l?.volume ?? l?.vol) || 0) > 0.0001 && normCeDate(l?.date));
            if (arr.length === 0) {
                return {
                    repDate: '',
                    oldestDate: '',
                    newestDate: '',
                    repAgeDays: null,
                    oldestAgeDays: null,
                    repCode: '-',
                    repShortTH: '-',
                    oldestShortTH: '-',
                    totalVol: 0,
                    layerCount: 0
                };
            }
            let totalVol = 0;
            let weightedMs = 0;
            let minMs = Infinity;
            let maxMs = -Infinity;
            let oldestDate = '';
            let newestDate = '';
            arr.forEach(l => {
                const v = parseFloat(l.volume ?? l.vol) || 0;
                const d = normCeDate(l.date);
                const ms = parseCeMidnightMs(d);
                if (!Number.isFinite(ms) || v <= 0) return;
                totalVol += v;
                weightedMs += ms * v;
                if (ms < minMs) { minMs = ms; oldestDate = d; }
                if (ms > maxMs) { maxMs = ms; newestDate = d; }
            });
            if (totalVol <= 0 || !Number.isFinite(minMs)) {
                return { repDate: '', oldestDate: '', newestDate: '', repAgeDays: null, oldestAgeDays: null, repCode: '-', repShortTH: '-', oldestShortTH: '-', totalVol: 0, layerCount: 0 };
            }
            const avgDateObj = new Date(Math.round(weightedMs / totalVol));
            const repDate = `${avgDateObj.getUTCFullYear()}-${pad2(avgDateObj.getUTCMonth() + 1)}-${pad2(avgDateObj.getUTCDate())}`;
            const repFmt = formatDateTH(repDate);
            const oldFmt = formatDateTH(oldestDate);
            const ref = refCeDate ? normCeDate(refCeDate) : '';
            return {
                repDate,
                oldestDate,
                newestDate,
                repAgeDays: diffDaysBetween(repDate, ref),
                oldestAgeDays: diffDaysBetween(oldestDate, ref),
                repCode: repFmt.repCode,
                repShortTH: repFmt.shortTH,
                repFullTH: repFmt.fullTH,
                oldestShortTH: oldFmt.shortTH,
                oldestFullTH: oldFmt.fullTH,
                totalVol: round4(totalVol),
                layerCount: arr.length
            };
        }

        function summarizeProvenance(provList, refCeDate) {
            const list = Array.isArray(provList) ? provList.filter(p => (parseFloat(p?.volume) || 0) > 0.0001) : [];
            if (list.length === 0) return { highDegRepDate: '', highDegRepCode: '-', highDegRepShortTH: '-', highDegAgeAtBlendDays: null, sources: [] };
            const bySrc = new Map();
            list.forEach(p => {
                const tid = String(p.sourceTankId || p.fromTank || p.tankId || '-').trim();
                const repD = normCeDate(p.sourceRepDate || p.date || '');
                const oldD = normCeDate(p.sourceOldestDate || p.date || '');
                const bDate = normCeDate(p.blendDate || '');
                const key = `${tid}::${repD}::${bDate}`;
                if (!bySrc.has(key)) {
                    const fmtS = formatDateTH(repD);
                    bySrc.set(key, {
                        sourceTankId: tid,
                        tankId: tid,
                        sourceRepDate: repD,
                        repDate: repD,
                        sourceOldestDate: oldD,
                        oldestDate: oldD,
                        sourceRepCode: fmtS.repCode,
                        repCode: fmtS.repCode,
                        sourceRepShortTH: fmtS.shortTH,
                        repShortTH: fmtS.shortTH,
                        blendDate: bDate,
                        sourceAgeAtBlendDays: p.sourceAgeAtBlendDays ?? (repD && bDate ? diffDaysBetween(repD, bDate) : null),
                        batches: new Set(),
                        volume: 0
                    });
                }
                const rec = bySrc.get(key);
                rec.volume = round4(rec.volume + (parseFloat(p.volume) || 0));
                if (p.sourceBatch && p.sourceBatch !== '-' && p.sourceBatch !== 'BLEND') rec.batches.add(String(p.sourceBatch));
            });
            const sources = Array.from(bySrc.values()).map(s => ({ ...s, batches: Array.from(s.batches) }));
            const rep = computeRepresentativeAging(
                sources.filter(s => s.sourceRepDate).map(s => ({ date: s.sourceRepDate, volume: s.volume })),
                refCeDate || (sources[0]?.blendDate || '')
            );
            const fmt = formatDateTH(rep.repDate);
            return {
                highDegRepDate: rep.repDate,
                highDegOldestDate: rep.oldestDate,
                highDegRepCode: fmt.repCode,
                highDegRepShortTH: fmt.shortTH,
                highDegRepFullTH: fmt.fullTH,
                highDegAgeAtBlendDays: rep.repAgeDays,
                sources
            };
        }

        function computeAgingAndLineage(transactions, customTanks, buildings, degreeGroups) {
            const txs = Array.isArray(transactions) ? transactions : [];
            const tanks = Array.isArray(customTanks) ? customTanks : [];
            const bldgs = buildings || {};
            const groups = normalizeDegreeGroups(degreeGroups);
            const tankById = {};
            tanks.forEach(t => { if (t?.id) tankById[t.id] = t; });

            const sorted = [...txs].sort((a, b) => {
                const da = normCeDate(a?.date);
                const db = normCeDate(b?.date);
                if (da !== db) return da.localeCompare(db);
                return (Number(a?.id) || 0) - (Number(b?.id) || 0);
            });

            const layersByTank = {};
            const blendGroupPool = {};
            const trfGroupPool = {};
            const lastDispatchedByTank = {};
            const dispatchedBottlingHistory = [];
            const txAgingMap = {};

            const resolveMeta = (tid, tx) => {
                const def = tankById[tid];
                const grp = def ? StockMSDegreeGroupsEngine.resolveTankGroup(def, bldgs, groups) : null;
                const deg = String(tx?.targetDegree || grp?.degreeKey || (isBottlingBufferTank(tid) ? '40' : '70'));
                const resolvedGrp = StockMSDegreeGroupsEngine.getByIdOrDegree(deg, groups);
                const isRaw = resolvedGrp ? resolvedGrp.category === 'raw' : (grp?.category === 'raw');
                return { deg, isRaw, grp: resolvedGrp || grp };
            };

            const cloneProv = (prov, ratio = 1) => (Array.isArray(prov) ? prov : []).map(p => ({
                ...p,
                volume: round4((parseFloat(p.volume) || 0) * ratio)
            })).filter(p => p.volume > 0.0001);

            const pullFifo = (tid, amount) => {
                if (!layersByTank[tid]) layersByTank[tid] = [];
                const arr = layersByTank[tid];
                let rem = parseFloat(amount) || 0;
                const pulled = [];
                while (rem > 0.0001 && arr.length > 0) {
                    const head = arr[0];
                    const take = Math.min(head.volume, rem);
                    const ratio = head.volume > 0 ? (take / head.volume) : 0;
                    if (take > 0.0001) {
                        pulled.push({
                            tankId: tid,
                            fromTank: head.fromTank || tid,
                            batch: head.batch || '-',
                            date: head.date,
                            volume: round4(take),
                            targetDegree: head.targetDegree,
                            highDegProvenance: cloneProv(head.highDegProvenance, ratio)
                        });
                    }
                    if (head.volume > rem + 0.0001) {
                        head.highDegProvenance = cloneProv(head.highDegProvenance, 1 - ratio);
                        head.volume = round4(head.volume - rem);
                        rem = 0;
                    } else {
                        rem = round4(rem - head.volume);
                        arr.shift();
                    }
                }
                return pulled;
            };

            sorted.forEach(tx => {
                const tid = String(tx?.tankId || '').trim();
                if (!tid) return;
                if (!layersByTank[tid]) layersByTank[tid] = [];
                const tp = String(tx.type || '').toUpperCase();
                const txDate = normCeDate(tx.date);
                const vol = parseFloat(tx.volume) || 0;
                const meta = resolveMeta(tid, tx);
                const gKey = (tx.relatedGroup !== undefined && tx.relatedGroup !== null && tx.relatedGroup !== '')
                    ? `grp:${tx.relatedGroup}`
                    : ((tx.relatedId !== undefined && tx.relatedId !== null && tx.relatedId !== '') ? `rid:${tx.relatedId}` : `dt:${txDate}`);

                if (tp === 'IN' || tp === 'INITIAL_IN') {
                    if (Array.isArray(tx.sourceLayers) && tx.sourceLayers.length > 0) {
                        tx.sourceLayers.forEach(l => {
                            const lv = parseFloat(l.volume ?? l.vol ?? 0) || 0;
                            if (lv > 0.0001) {
                                layersByTank[tid].push({
                                    batch: l.batch || tx.batch || '-',
                                    volume: round4(lv),
                                    date: normCeDate(l.date || txDate) || txDate,
                                    targetDegree: tx.targetDegree || l.targetDegree || meta.deg,
                                    fromTank: l.fromTank || tid,
                                    highDegProvenance: []
                                });
                            }
                        });
                    } else if (vol > 0.0001) {
                        layersByTank[tid].push({
                            batch: tx.batch || '-',
                            volume: round4(vol),
                            date: txDate,
                            targetDegree: meta.deg,
                            fromTank: tid,
                            highDegProvenance: []
                        });
                    }
                    const curRep = computeRepresentativeAging(layersByTank[tid], txDate);
                    txAgingMap[String(tx.id)] = { ...curRep, date: txDate };
                } else if (tp === 'TRANSFER_OUT') {
                    const pulled = pullFifo(tid, vol);
                    if (!trfGroupPool[gKey]) trfGroupPool[gKey] = [];
                    pulled.forEach(p => trfGroupPool[gKey].push(p));

                    const repOut = computeRepresentativeAging(pulled, txDate);
                    const allProv = pulled.reduce((acc, p) => acc.concat(p.highDegProvenance || []), []);
                    const highSum = summarizeProvenance(allProv, txDate);
                    const dest = String(tx.toTank || tx.destinationTank || '').trim();
                    const isToBottling = !meta.isRaw && (isBottlingBufferTank(dest) || isBottlingBufferTank(tid));
                    const info = {
                        txId: tx.id,
                        date: txDate,
                        tankId: tid,
                        destTankId: dest || '-',
                        degree: meta.deg,
                        volume: round4(vol),
                        batches: [...new Set(pulled.map(p => p.batch).filter(b => b && b !== '-'))],
                        finishedRepDate: repOut.repDate,
                        finishedRepCode: repOut.repCode,
                        finishedRepShortTH: repOut.repShortTH,
                        finishedOldestDate: repOut.oldestDate,
                        finishedOldestShortTH: repOut.oldestShortTH,
                        finishedAgedDays: repOut.repAgeDays,
                        finishedOldestAgedDays: repOut.oldestAgeDays,
                        highDegRepDate: highSum.highDegRepDate,
                        highDegRepCode: highSum.highDegRepCode,
                        highDegRepShortTH: highSum.highDegRepShortTH,
                        highDegSources: highSum.sources,
                        notes: tx.notes || '',
                        feMeta: tx.feMeta || null,
                        isBufferOut: false
                    };
                    txAgingMap[String(tx.id)] = info;
                    if (!meta.isRaw && (isToBottling || !isBottlingBufferTank(tid))) {
                        if (isToBottling) {
                            dispatchedBottlingHistory.push(info);
                        }
                        lastDispatchedByTank[tid] = info;
                    }
                } else if (tp === 'TRANSFER_IN') {
                    const pool = trfGroupPool[gKey];
                    if (Array.isArray(pool) && pool.length > 0 && vol > 0.0001) {
                        const totalPoolVol = pool.reduce((s, p) => s + p.volume, 0);
                        const ratio = totalPoolVol > 0 ? Math.min(1.5, vol / totalPoolVol) : 1;
                        pool.forEach(p => {
                            const takeV = round4(p.volume * ratio);
                            if (takeV > 0.0001) {
                                layersByTank[tid].push({
                                    batch: p.batch || tx.batch || '-',
                                    volume: takeV,
                                    date: normCeDate(p.date || txDate) || txDate,
                                    targetDegree: tx.targetDegree || p.targetDegree || meta.deg,
                                    fromTank: p.tankId || tx.fromTank || tid,
                                    highDegProvenance: cloneProv(p.highDegProvenance, ratio)
                                });
                            }
                        });
                    } else if (Array.isArray(tx.sourceLayers) && tx.sourceLayers.length > 0) {
                        tx.sourceLayers.forEach(l => {
                            const lv = parseFloat(l.volume ?? l.vol ?? 0) || 0;
                            if (lv > 0.0001) {
                                layersByTank[tid].push({
                                    batch: l.batch || tx.batch || '-',
                                    volume: round4(lv),
                                    date: normCeDate(l.date || txDate) || txDate,
                                    targetDegree: tx.targetDegree || l.targetDegree || meta.deg,
                                    fromTank: l.fromTank || l.tankId || tx.fromTank || tid,
                                    highDegProvenance: Array.isArray(l.highDegProvenance) ? cloneProv(l.highDegProvenance, 1) : []
                                });
                            }
                        });
                    } else if (vol > 0.0001) {
                        layersByTank[tid].push({
                            batch: tx.batch || '-',
                            volume: round4(vol),
                            date: txDate,
                            targetDegree: meta.deg,
                            fromTank: tx.fromTank || tid,
                            highDegProvenance: []
                        });
                    }
                    txAgingMap[String(tx.id)] = { ...computeRepresentativeAging(layersByTank[tid], txDate), date: txDate };
                } else if (tp === 'BLEND_OUT') {
                    const pulled = pullFifo(tid, vol);
                    const srcRep = computeRepresentativeAging(pulled, txDate);
                    if (!blendGroupPool[gKey]) blendGroupPool[gKey] = [];
                    if (pulled.length > 0) {
                        pulled.forEach(p => {
                            blendGroupPool[gKey].push({
                                sourceTankId: tid,
                                sourceBatch: p.batch || tx.batch || '-',
                                sourceRepDate: srcRep.repDate || normCeDate(p.date) || txDate,
                                sourceOldestDate: srcRep.oldestDate || normCeDate(p.date) || txDate,
                                sourceAgeAtBlendDays: diffDaysBetween(srcRep.repDate || p.date || txDate, txDate),
                                volume: p.volume,
                                blendDate: txDate
                            });
                        });
                    } else if (vol > 0.0001) {
                        blendGroupPool[gKey].push({
                            sourceTankId: tid,
                            sourceBatch: tx.batch || '-',
                            sourceRepDate: txDate,
                            sourceOldestDate: txDate,
                            sourceAgeAtBlendDays: 0,
                            volume: round4(vol),
                            blendDate: txDate
                        });
                    }
                    const info = {
                        txId: tx.id,
                        date: txDate,
                        tankId: tid,
                        degree: meta.deg,
                        volume: round4(vol),
                        batches: [...new Set(pulled.map(p => p.batch).filter(b => b && b !== '-'))],
                        highDegRepDate: srcRep.repDate,
                        highDegRepCode: srcRep.repCode,
                        highDegRepShortTH: srcRep.repShortTH,
                        highDegOldestDate: srcRep.oldestDate,
                        highDegOldestShortTH: srcRep.oldestShortTH,
                        highDegAgeAtBlendDays: srcRep.repAgeDays
                    };
                    txAgingMap[String(tx.id)] = info;
                    lastDispatchedByTank[tid] = info;
                } else if (tp === 'BLEND_IN') {
                    let prov = [];
                    const gPool = blendGroupPool[gKey];
                    if (Array.isArray(gPool) && gPool.length > 0) {
                        const sumSrc = gPool.reduce((s, p) => s + p.volume, 0);
                        const scale = sumSrc > 0 ? (vol / sumSrc) : 1;
                        prov = gPool.map(p => ({ ...p, volume: round4(p.volume * scale) })).filter(p => p.volume > 0.0001);
                    } else if (Array.isArray(tx.sourceLayers) && tx.sourceLayers.length > 0) {
                        prov = tx.sourceLayers.map(l => {
                            const lDate = normCeDate(l.sourceDate || l.date || txDate) || txDate;
                            return {
                                sourceTankId: l.sourceTankId || l.fromTank || l.tankId || '-',
                                sourceBatch: l.sourceBatch || l.batch || '-',
                                sourceRepDate: lDate,
                                sourceOldestDate: lDate,
                                sourceAgeAtBlendDays: diffDaysBetween(lDate, txDate),
                                volume: round4(l.volume ?? l.vol ?? 0),
                                blendDate: txDate
                            };
                        }).filter(p => p.volume > 0.0001);
                    }
                    const highSum = summarizeProvenance(prov, txDate);
                    if (vol > 0.0001) {
                        layersByTank[tid].push({
                            batch: tx.batch || '-',
                            volume: round4(vol),
                            date: txDate,
                            targetDegree: meta.deg,
                            fromTank: tid,
                            highDegProvenance: prov
                        });
                    }
                    txAgingMap[String(tx.id)] = {
                        ...computeRepresentativeAging(layersByTank[tid], txDate),
                        date: txDate,
                        highDegRepDate: highSum.highDegRepDate,
                        highDegRepCode: highSum.highDegRepCode,
                        highDegRepShortTH: highSum.highDegRepShortTH,
                        highDegSources: highSum.sources
                    };
                } else if (tp === 'OUT') {
                    const pulled = pullFifo(tid, vol);
                    const repOut = computeRepresentativeAging(pulled, txDate);
                    const allProv = pulled.reduce((acc, p) => acc.concat(p.highDegProvenance || []), []);
                    const highSum = summarizeProvenance(allProv, txDate);
                    const batches = [...new Set(pulled.map(p => p.batch).filter(b => b && b !== '-'))];
                    const srcFromLayer = [...new Set(pulled.map(p => p.fromTank).filter(Boolean))];
                    const info = {
                        txId: tx.id,
                        date: txDate,
                        tankId: tid,
                        sourceStorageTanks: srcFromLayer,
                        destTankId: 'บรรจุขวด (Bottling)',
                        degree: meta.deg,
                        volume: round4(vol),
                        batches,
                        finishedRepDate: repOut.repDate,
                        finishedRepCode: repOut.repCode,
                        finishedRepShortTH: repOut.repShortTH,
                        finishedOldestDate: repOut.oldestDate,
                        finishedOldestShortTH: repOut.oldestShortTH,
                        finishedAgedDays: repOut.repAgeDays,
                        finishedOldestAgedDays: repOut.oldestAgeDays,
                        highDegRepDate: highSum.highDegRepDate,
                        highDegRepCode: highSum.highDegRepCode,
                        highDegRepShortTH: highSum.highDegRepShortTH,
                        highDegSources: highSum.sources,
                        notes: tx.notes || '',
                        feMeta: tx.feMeta || null,
                        isBufferOut: isBottlingBufferTank(tid)
                    };
                    txAgingMap[String(tx.id)] = info;
                    if (!meta.isRaw) {
                        dispatchedBottlingHistory.push(info);
                        lastDispatchedByTank[tid] = info;
                    }
                }
            });

            const todayCe = (() => {
                const now = new Date();
                return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
            })();
            const tankAgingMap = {};
            const allTankIds = new Set([...tanks.map(t => t.id), ...Object.keys(layersByTank), ...Object.keys(lastDispatchedByTank)]);
            allTankIds.forEach(tid => {
                const layers = (layersByTank[tid] || []).filter(l => l.volume > 0.0001);
                const curRep = computeRepresentativeAging(layers, todayCe);
                const allProv = layers.reduce((acc, l) => acc.concat(l.highDegProvenance || []), []);
                const highSum = summarizeProvenance(allProv, todayCe);
                tankAgingMap[tid] = {
                    tankId: tid,
                    layers,
                    ...curRep,
                    highDegRepDate: highSum.highDegRepDate,
                    highDegRepCode: highSum.highDegRepCode,
                    highDegRepShortTH: highSum.highDegRepShortTH,
                    highDegSources: highSum.sources,
                    lastDispatched: lastDispatchedByTank[tid] || null
                };
            });

            return {
                tankAgingMap,
                lastDispatchedByTank,
                dispatchedBottlingHistory: dispatchedBottlingHistory.slice().reverse(),
                txAgingMap
            };
        }

        return {
            normCeDate,
            formatDateTH,
            diffDaysBetween,
            computeRepresentativeAging,
            summarizeProvenance,
            computeAgingAndLineage
        };
    })();
    window.StockMSAging = StockMSAgingEngine;

    // =========================================================================
    // 2. UTILITIES (HTML Escape + Deterministic SHA-256 + Cloud Status)
    // =========================================================================
    function escapeHtml(str) {
        if (str === null || str === undefined) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }
    window.escapeHtml = escapeHtml;

    // Pure-JS SHA-256 so hashing works cleanly even on file:// or HTTP LAN contexts
    function sha256Sync(ascii) {
        function rightRotate(value, amount) {
            return (value >>> amount) | (value << (32 - amount));
        }
        const mathPow = Math.pow;
        const maxWord = mathPow(2, 32);
        let result = '';
        const words = [];
        const utf8 = unescape(encodeURIComponent(ascii));
        const asciiBitLength = utf8.length * 8;

        const hash = sha256Sync.h = sha256Sync.h || [];
        const k = sha256Sync.k = sha256Sync.k || [];
        let primeCounter = k.length;
        const isComposite = {};
        for (let candidate = 2; primeCounter < 64; candidate++) {
            if (!isComposite[candidate]) {
                for (let i = 0; i < 313; i += candidate) isComposite[i] = candidate;
                hash[primeCounter] = (mathPow(candidate, 0.5) * maxWord) | 0;
                k[primeCounter++] = (mathPow(candidate, 1 / 3) * maxWord) | 0;
            }
        }

        let str = utf8 + '\x80';
        while (str.length % 64 - 56) str += '\x00';
        for (let i = 0; i < str.length; i++) {
            const j = str.charCodeAt(i);
            words[i >> 2] |= j << ((3 - i) % 4) * 8;
        }
        words[words.length] = ((asciiBitLength / maxWord) | 0);
        words[words.length] = (asciiBitLength | 0);

        const hCopy = hash.slice(0, 8);
        for (let j = 0; j < words.length;) {
            const w = words.slice(j, j += 16);
            const oldHash = hCopy.slice(0);
            for (let i = 0; i < 64; i++) {
                const w15 = w[i - 15], w2 = w[i - 2];
                const a = hCopy[0], e = hCopy[4];
                const temp1 = hCopy[7]
                    + (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25))
                    + ((e & hCopy[5]) ^ ((~e) & hCopy[6]))
                    + k[i]
                    + (w[i] = (i < 16) ? w[i] : (
                        w[i - 16]
                        + (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3))
                        + w[i - 7]
                        + (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))
                    ) | 0);
                const temp2 = (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22))
                    + ((a & hCopy[1]) ^ (a & hCopy[2]) ^ (hCopy[1] & hCopy[2]));
                hCopy.unshift((temp1 + temp2) | 0);
                hCopy[4] = (hCopy[4] + temp1) | 0;
                hCopy.pop();
            }
            for (let i = 0; i < 8; i++) hCopy[i] = (hCopy[i] + oldHash[i]) | 0;
        }
        for (let i = 0; i < 8; i++) {
            for (let j = 3; j + 1; j--) {
                const b = (hCopy[i] >> (j * 8)) & 255;
                result += ((b < 16) ? 0 : '') + b.toString(16);
            }
        }
        return result;
    }

    function hashPasswordWithSalt(password, salt) {
        let digest = sha256Sync(`${salt}:${password}:${HASH_PEPPER}`);
        for (let i = 0; i < 64; i++) {
            digest = sha256Sync(`${digest}:${salt}:${i}`);
        }
        return digest;
    }

    // Guarantees >= 18 char cloud auth credential even when user password is 5 chars
    function deriveFirebaseAuthSecret(username, plainPassword) {
        return 'StkMS#' + sha256Sync(`fbauth:${username}:${plainPassword}`).slice(0, 14);
    }

    function buildAuthEmail(username, authVersion) {
        const ver = Number(authVersion) || 1;
        return ver > 1
            ? `${username}.v${ver}@${AUTH_EMAIL_DOMAIN}`
            : `${username}@${AUTH_EMAIL_DOMAIN}`;
    }

    function parseUsername(raw) {
        return String(raw || '')
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9._-]/g, '')
            .replace(/\.{2,}/g, '.')
            .replace(/^[._-]+/, '')
            .replace(/\.+$/, '')
            .slice(0, 32);
    }

    function isValidStockmsUsername(u) {
        if (typeof u !== 'string' || u.length < 2 || u.length > 32) return false;
        if (!/^[a-z0-9][a-z0-9._-]{0,30}[a-z0-9_-]$/.test(u)) return false;
        if (u.includes('..') || /\.v[0-9]+(?:\.|$)/.test(u)) return false;
        return true;
    }

    function generateSalt(username) {
        const rnd = (typeof crypto !== 'undefined' && crypto.getRandomValues)
            ? Array.from(crypto.getRandomValues(new Uint8Array(8))).map(b => b.toString(16).padStart(2, '0')).join('')
            : sha256Sync(username + ':' + Date.now() + ':' + Math.random()).slice(0, 16);
        return `salt_${rnd}`;
    }

    // =========================================================================
    // 3. FIREBASE APP INITIALIZATION
    // =========================================================================
    let fbApp = null;
    let fbAuth = null;
    let fbDb = null;
    let fbSecondaryApp = null;
    let fbSecondaryAuth = null;
    let cloudAvailable = false;
    let cloudStatus = 'connecting'; // 'online' | 'syncing' | 'offline'
    let cloudStatusNote = 'กำลังเชื่อมต่อระบบฐานข้อมูล...';
    let lastSnapshotSyncAt = null;
    let unsubscribeFactorySnap = null;
    let unsubscribeAuditLogsSnap = null;
    let unsubscribeUsersPresenceSnap = null;
    let unsubscribeSelfUserSnap = null;
    let isHandlingPasswordKick = false;
    let cloudSyncTimer = null;
    let pendingDiffTimer = null;
    let presenceHeartbeatTimer = null;
    let pendingDiffBeforeMap = {};
    let isApplyingRollback = false;
    let unreadAdminLogsCount = 0;
    let onlineUsersMap = {};
    let kmTankMatrixBuilding = 'ALL';
    let globalBcChannel = null;
    let adminCompareChart = null;
    let adminTopRankChart = null;
    let adminPolicyMetricsChart = null;
    let adminDegreeMixChart = null;
    let adminCompareCachedRows = [];
    let adminTopRankMetric = 'prod';
    let adminTopRankPeriod = '30d';
    let adminInsightCategoryFilter = 'ALL';
    let currentMobileTab = 'home';

    function initFirebaseInstances() {
        if (IS_STAGING) {
            fbApp = null;
            fbAuth = null;
            fbDb = null;
            cloudAvailable = false;
            cloudStatus = 'online';
            cloudStatusNote = 'STAGING SANDBOX (ข้อมูลจริงจำลอง • ไม่กระทบฐานข้อมูลจริง)';
            return false;
        }
        try {
            if (!isCloudConfigured()) {
                cloudAvailable = false;
                cloudStatus = 'offline';
                cloudStatusNote = 'ยังไม่ได้เชื่อมต่อฐานข้อมูลกลาง (โหมดแคชในเครื่อง)';
                return false;
            }
            if (typeof firebase === 'undefined') {
                cloudStatus = 'offline';
                cloudStatusNote = 'โหมดแคชข้อมูลในเครื่อง (Offline Cache)';
                return false;
            }
            if (!firebase.apps || !firebase.apps.length) {
                fbApp = firebase.initializeApp(FIREBASE_CONFIG);
            } else {
                fbApp = firebase.app();
            }
            fbAuth = firebase.auth(fbApp);
            fbDb = firebase.firestore(fbApp);
            // Persist offline cache if supported
            if (fbDb && typeof fbDb.enablePersistence === 'function') {
                fbDb.enablePersistence({ synchronizeTabs: true }).catch(() => { /* ignore multi-tab / unsupported */ });
            }
            cloudAvailable = true;
            cloudStatus = 'online';
            cloudStatusNote = 'ระบบซิงค์ข้อมูลออนไลน์พร้อมใช้งาน';
            return true;
        } catch (err) {
            console.warn('Cloud init warning:', err?.code || err?.message || 'init-error');
            cloudStatus = 'offline';
            cloudStatusNote = 'ทำงานในโหมดแคชภายในเครื่อง (Offline Cache)';
            return false;
        }
    }

    function getSecondaryAuth() {
        if (IS_STAGING || !isCloudConfigured() || typeof firebase === 'undefined') return null;
        if (!fbSecondaryApp) {
            fbSecondaryApp = firebase.apps.find(a => a.name === 'StockMSSecondaryAuth')
                || firebase.initializeApp(FIREBASE_CONFIG, 'StockMSSecondaryAuth');
            fbSecondaryAuth = firebase.auth(fbSecondaryApp);
        }
        return fbSecondaryAuth;
    }

    function updateCloudBadgeUI() {
        const cls = IS_STAGING ? 'syncing' : (cloudStatus === 'online' ? 'online' : (cloudStatus === 'syncing' ? 'syncing' : 'offline'));
        const tsShort = lastSnapshotSyncAt ? new Date(lastSnapshotSyncAt).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
        const label = IS_STAGING
            ? (tsShort ? `STAGING • ซิงค์ ${tsShort}` : 'STAGING SANDBOX (ไม่กระทบ DB จริง)')
            : (cloudStatus === 'online'
                ? (tsShort ? `DB & Snapshot ${tsShort}` : 'DB & Snapshot พร้อม')
                : (cloudStatus === 'syncing' ? 'กำลังซิงค์ DB...' : 'บันทึกแคช (รอซิงค์)'));
        const tooltip = IS_STAGING
            ? 'โหมดพัฒนา/ทดสอบ (Staging Sandbox) • ใช้ข้อมูลจริงจำลอง ซิงค์ข้ามไฟล์ทันที ไม่เขียนทับฐานข้อมูลจริง (Production)'
            : (isReadOnlySession()
                ? `${cloudStatusNote} • โหมดผู้จัดการกลุ่ม (ดูข้อมูลอย่างเดียว)`
                : (cloudStatus === 'online'
                    ? `${cloudStatusNote} • ระบบบันทึกอัตโนมัติทุกครั้งที่แก้ไข (คลิกเพื่อตรวจสอบ/ซิงค์ซ้ำ)`
                    : `${cloudStatusNote} • คลิกเพื่อตรวจสอบหรือซิงค์ขึ้นฐานข้อมูล`));
        document.querySelectorAll('.stockms-cloud-status-target').forEach(el => {
            el.className = `stockms-cloud-badge ${cls} stockms-cloud-status-target cursor-pointer`;
            el.title = tooltip;
            el.setAttribute('role', 'button');
            if (!el.getAttribute('onclick')) {
                el.setAttribute('onclick', 'window.StockMSStorage && window.StockMSStorage.syncNow && window.StockMSStorage.syncNow()');
            }
            el.innerHTML = `<span class="w-1.5 h-1.5 rounded-full ${IS_STAGING ? 'bg-amber-500' : (cloudStatus === 'online' ? 'bg-emerald-500' : (cloudStatus === 'syncing' ? 'bg-amber-500 animate-ping' : 'bg-rose-500'))}"></span><span>${escapeHtml(label)}</span>`;
        });
        const retryBtn = document.getElementById('navSnapshotSyncBtn');
        if (retryBtn) {
            if (IS_STAGING || cloudStatus === 'online') {
                retryBtn.classList.add('hidden');
            } else {
                retryBtn.classList.remove('hidden');
            }
        }
        const modalBadge = document.getElementById('adminSnapshotSyncStatusBadge');
        if (modalBadge) {
            modalBadge.textContent = label;
            modalBadge.className = `inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-extrabold border ${IS_STAGING ? 'bg-amber-50 border-amber-300 text-amber-800' : (cloudStatus === 'online' ? 'bg-blue-50 border-blue-200 text-blue-700' : (cloudStatus === 'syncing' ? 'bg-amber-50 border-amber-200 text-amber-700' : 'bg-rose-50 border-rose-200 text-rose-700'))}`;
        }
    }

    // =========================================================================
    // 4. USER REGISTRY (Seeded Users + Firestore Users)
    // =========================================================================
    function getLocalUsersRegistry() {
        let reg = {};
        try {
            reg = JSON.parse(localStorage.getItem(LOCAL_USERS_KEY)) || {};
        } catch (e) { reg = {}; }

        let modified = false;
        // Staging-only one-time restore: reset every seeded account's credentials back to the
        // original captured DB record (bump STAGING_PWD_RESTORE_VERSION to run again).
        const STAGING_PWD_RESTORE_VERSION = '1';
        const STAGING_PWD_RESTORE_KEY = nsKey('pwd_restore_marker');
        if (IS_STAGING && typeof window !== 'undefined' && window.__STOCKMS_STAGING_SEED__?.users) {
            let restoreDone = false;
            try { restoreDone = localStorage.getItem(STAGING_PWD_RESTORE_KEY) === STAGING_PWD_RESTORE_VERSION; } catch (e) { }
            if (!restoreDone) {
                Object.entries(window.__STOCKMS_STAGING_SEED__.users).forEach(([uname, uObj]) => {
                    if (!uObj || typeof uObj !== 'object') return;
                    reg[uname] = {
                        ...uObj,
                        username: uname,
                        authEmail: uObj.authEmail || buildAuthEmail(uname, uObj.authVersion || 1),
                        active: uObj.active !== false
                    };
                });
                SEED_USERS_SPEC.forEach(spec => {
                    if (window.__STOCKMS_STAGING_SEED__.users[spec.username]) return;
                    const salt = `seed_${spec.username}_v1`;
                    reg[spec.username] = {
                        ...(reg[spec.username] || {}),
                        username: spec.username,
                        displayName: reg[spec.username]?.displayName || spec.displayName,
                        role: spec.role,
                        salt,
                        passwordHash: hashPasswordWithSalt(spec.plain, salt),
                        authVersion: 1,
                        authEmail: buildAuthEmail(spec.username, 1),
                        active: true
                    };
                    delete reg[spec.username].passwordChangedByUserAt;
                });
                modified = true;
                try { localStorage.setItem(STAGING_PWD_RESTORE_KEY, STAGING_PWD_RESTORE_VERSION); } catch (e) { }
            }
            Object.entries(window.__STOCKMS_STAGING_SEED__.users).forEach(([uname, uObj]) => {
                if (!reg[uname] && uObj && typeof uObj === 'object') {
                    reg[uname] = {
                        ...uObj,
                        username: uname,
                        authEmail: uObj.authEmail || buildAuthEmail(uname, uObj.authVersion || 1),
                        active: uObj.active !== false
                    };
                    modified = true;
                }
            });
        }
        SEED_USERS_SPEC.forEach(spec => {
            if (!reg[spec.username]) {
                const salt = `seed_${spec.username}_v1`;
                reg[spec.username] = {
                    username: spec.username,
                    displayName: spec.displayName,
                    role: spec.role,
                    salt,
                    passwordHash: hashPasswordWithSalt(spec.plain, salt),
                    authVersion: 1,
                    authEmail: buildAuthEmail(spec.username, 1),
                    active: true,
                    createdAt: '2025-01-01T00:00:00.000Z',
                    updatedAt: '2025-01-01T00:00:00.000Z',
                    createdBy: 'system'
                };
                modified = true;
            }
        });
        // Heal stale cached authEmail entries (e.g. opened before group Cloud project binding or domain change)
        const expectedSuffix = `@${AUTH_EMAIL_DOMAIN}`;
        Object.keys(reg).forEach(uname => {
            const rec = reg[uname];
            if (!rec || typeof rec !== 'object') return;
            const curEmail = String(rec.authEmail || '').trim().toLowerCase();
            if (!curEmail || !curEmail.endsWith(expectedSuffix) || /replace_with_/i.test(curEmail)) {
                rec.authEmail = buildAuthEmail(uname, rec.authVersion || 1);
                modified = true;
            }
        });
        if (modified) saveLocalUsersRegistry(reg);
        return reg;
    }

    function saveLocalUsersRegistry(reg) {
        try {
            localStorage.setItem(LOCAL_USERS_KEY, JSON.stringify(reg));
        } catch (e) {
            console.warn('Could not save user registry:', e);
        }
    }

    function getSession() {
        try {
            const raw = sessionStorage.getItem(SESSION_STORAGE_KEY) || localStorage.getItem(SESSION_STORAGE_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    function saveSession(sessionObj, rememberMe = true) {
        try {
            const serialized = JSON.stringify(sessionObj);
            sessionStorage.setItem(SESSION_STORAGE_KEY, serialized);
            if (rememberMe) {
                localStorage.setItem(SESSION_STORAGE_KEY, serialized);
            } else {
                localStorage.removeItem(SESSION_STORAGE_KEY);
            }
        } catch (e) { }
    }

    function readLocalPresenceMap() {
        try {
            const raw = JSON.parse(localStorage.getItem(PRESENCE_STORAGE_KEY) || '{}');
            return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
        } catch (e) {
            return {};
        }
    }

    function saveLocalPresenceEntry(username, displayName, role, activeFactory, onlineStatus) {
        if (!username) return;
        const nowIso = new Date().toISOString();
        const entry = {
            username,
            displayName: displayName || username,
            role: role || 'factory',
            activeFactory: activeFactory || username,
            onlineStatus: !!onlineStatus,
            lastSeenAt: nowIso
        };
        const map = readLocalPresenceMap();
        map[username] = entry;
        onlineUsersMap[username] = { ...(onlineUsersMap[username] || {}), ...entry };
        try { localStorage.setItem(PRESENCE_STORAGE_KEY, JSON.stringify(map)); } catch (e) { }
        return entry;
    }

    function isUserConsideredOnline(rec) {
        if (!rec || rec.onlineStatus !== true) return false;
        const ts = Date.parse(rec.lastSeenAt || rec.updatedAt || '0') || 0;
        return ts > 0 && (Date.now() - ts) <= PRESENCE_ONLINE_WINDOW_MS;
    }

    function stopPresenceHeartbeat() {
        if (presenceHeartbeatTimer) {
            clearInterval(presenceHeartbeatTimer);
            presenceHeartbeatTimer = null;
        }
    }

    async function publishUserPresence(onlineStatus = true) {
        const s = getSession();
        if (!s || !s.username) return;
        const activeFactory = getActiveFactoryId();
        const entry = saveLocalPresenceEntry(s.username, s.displayName, s.role, activeFactory, onlineStatus);
        try {
            globalBcChannel?.postMessage({ type: 'USER_PRESENCE_HEARTBEAT', entry });
        } catch (e) { }
        renderOnlinePresenceUI();
        // ADR-004: Skip Firestore presence writes when tab is hidden OR Quota Guard >= 85% (except explicit logout)
        if (onlineStatus && typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        if (onlineStatus && isQuotaGuardActive()) return;
        if (fbDb && fbAuth?.currentUser) {
            const nowIso = new Date().toISOString();
            const presencePayload = {
                username: s.username,
                displayName: s.displayName || s.username,
                role: s.role || 'factory',
                activeFactory: activeFactory || s.username,
                onlineStatus: !!onlineStatus,
                lastSeenAt: nowIso,
                updatedAt: nowIso
            };
            try {
                await withCloudTimeout(
                    fbDb.collection('presence').doc(s.username).set(presencePayload, { merge: true }),
                    6000,
                    'presence-timeout'
                );
                trackQuotaOp({ writes: 1 });
            } catch (e) { /* Ignore if offline or quota exhausted */ }
        }
    }

    function startPresenceHeartbeat() {
        stopPresenceHeartbeat();
        publishUserPresence(true);
        // 5-minute heartbeat tuned for 4-5 factory groups (~756 writes/day across 7 accounts = 3.8% daily limit)
        presenceHeartbeatTimer = setInterval(() => {
            if (getSession()) publishUserPresence(true);
        }, PRESENCE_HEARTBEAT_MS);
    }

    function getMergedPresenceList() {
        const merged = { ...readLocalPresenceMap(), ...onlineUsersMap };
        return Object.values(merged)
            .filter(isUserConsideredOnline)
            .sort((a, b) => (a.username === 'admin' ? -1 : a.username.localeCompare(b.username)));
    }

    function renderOnlinePresenceUI() {
        const s = getSession();
        const wrap = document.getElementById('navAdminOnlineUsersWrap');
        const listEl = document.getElementById('navAdminOnlineUsersList');
        const countEl = document.getElementById('navAdminOnlineCount');
        const activeNow = getMergedPresenceList();

        if (wrap) {
            if (!s) {
                wrap.classList.add('hidden');
                wrap.classList.remove('flex');
            } else {
                wrap.classList.remove('hidden');
                wrap.classList.add('flex');
                if (countEl) countEl.textContent = String(activeNow.length);
                if (listEl) {
                    listEl.innerHTML = activeNow.length
                        ? activeNow.slice(0, 5).map(u => `<span class="stockms-online-pill" title="${escapeHtml(u.displayName || u.username)} (${escapeHtml(u.activeFactory || u.username)})"><span class="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>${escapeHtml(u.username)}</span>`).join('')
                        + (activeNow.length > 5 ? `<span class="text-[10px] font-bold text-slate-500">+${activeNow.length - 5}</span>` : '')
                        : '<span class="text-[10px] text-slate-400">ออนไลน์: 0</span>';
                }
            }
        }

        const kmOnlineCount = document.getElementById('kmOnlineCount');
        const kmOnlinePills = document.getElementById('kmOnlineUsersPills');
        if (kmOnlineCount) kmOnlineCount.textContent = String(activeNow.length);
        if (kmOnlinePills) {
            kmOnlinePills.innerHTML = activeNow.length
                ? activeNow.slice(0, 6).map(u => `<span class="stockms-online-pill"><span class="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>${escapeHtml(u.username)}</span>`).join('')
                + (activeNow.length > 6 ? `<span class="text-[10px] font-bold text-slate-500">+${activeNow.length - 6}</span>` : '')
                : '<span class="text-[10px] text-slate-400">ยังไม่มีผู้ใช้งานออนไลน์</span>';
        }

        const usersModal = document.getElementById('adminUserManagerModal');
        if (s?.role === 'admin' && usersModal && !usersModal.classList.contains('hidden')) {
            renderAdminUsersTable();
        }
        const onlineModal = document.getElementById('onlineUsersModal');
        if (s && onlineModal && !onlineModal.classList.contains('hidden')) {
            renderOnlineUsersModalBody();
        }
    }

    function subscribeUsersPresenceRealtime() {
        if (unsubscribeUsersPresenceSnap) {
            try { unsubscribeUsersPresenceSnap(); } catch (e) { }
            unsubscribeUsersPresenceSnap = null;
        }
        const s = getSession();
        if (!s) return;
        renderOnlinePresenceUI();
        if (!fbDb || !fbAuth?.currentUser) return;

        const handlePresenceDoc = (d) => {
            if (!d || !d.username) return;
            const prev = onlineUsersMap[d.username] || {};
            const prevTs = Date.parse(prev.lastSeenAt || prev.updatedAt || '0') || 0;
            const nextTs = Date.parse(d.lastSeenAt || d.updatedAt || '0') || 0;
            if (nextTs >= prevTs || !prev.lastSeenAt) {
                onlineUsersMap[d.username] = {
                    username: d.username,
                    displayName: d.displayName || d.username,
                    role: d.role || 'factory',
                    activeFactory: d.activeFactory || (d.username === 'admin' ? getActiveFactoryId() : d.username),
                    onlineStatus: d.onlineStatus === true,
                    lastSeenAt: d.lastSeenAt || d.updatedAt || null
                };
            }
        };

        const presenceQuery = canViewAllFactories(s)
            ? fbDb.collection('presence')
            : fbDb.collection('presence').where('activeFactory', '==', s.username);
        const unsubPresence = presenceQuery.onSnapshot((snap) => {
            snap.forEach(doc => handlePresenceDoc(doc.data() || {}));
            renderOnlinePresenceUI();
        }, () => { });

        let unsubUsers = null;
        if (s.role === 'admin') {
            unsubUsers = fbDb.collection('users').onSnapshot((snap) => {
                snap.forEach(doc => handlePresenceDoc(doc.data() || {}));
                renderOnlinePresenceUI();
            }, () => { });
        }

        unsubscribeUsersPresenceSnap = () => {
            try { unsubPresence(); } catch (e) { }
            if (unsubUsers) try { unsubUsers(); } catch (e) { }
        };
    }

    function getPasswordFingerprint(hash) {
        if (!hash) return '';
        return sha256Sync(`fp::${String(hash)}`).slice(0, 20);
    }

    function clearSession(onlyForUsername = null) {
        stopPresenceHeartbeat();
        sessionStorage.removeItem(SESSION_STORAGE_KEY);
        sessionStorage.removeItem('qc_power_user');
        if (!onlyForUsername) {
            localStorage.removeItem(SESSION_STORAGE_KEY);
        } else {
            try {
                const raw = localStorage.getItem(SESSION_STORAGE_KEY);
                const parsed = raw ? JSON.parse(raw) : null;
                if (!parsed || !parsed.username || parsed.username === onlyForUsername) {
                    localStorage.removeItem(SESSION_STORAGE_KEY);
                }
            } catch (e) {
                localStorage.removeItem(SESSION_STORAGE_KEY);
            }
        }
        if (pendingDiffTimer) {
            clearTimeout(pendingDiffTimer);
            pendingDiffTimer = null;
        }
        pendingDiffBeforeMap = {};
        unreadAdminLogsCount = 0;
        updateAdminLogsBadgeUI();
        if (unsubscribeAuditLogsSnap) {
            try { unsubscribeAuditLogsSnap(); } catch (e) { }
            unsubscribeAuditLogsSnap = null;
        }
        if (unsubscribeUsersPresenceSnap) {
            try { unsubscribeUsersPresenceSnap(); } catch (e) { }
            unsubscribeUsersPresenceSnap = null;
        }
        if (unsubscribeSelfUserSnap) {
            try { unsubscribeSelfUserSnap(); } catch (e) { }
            unsubscribeSelfUserSnap = null;
        }
        if (typeof window.lockQCPowerUser === 'function') {
            try { window.lockQCPowerUser(true); } catch (e) { }
        }
    }

    function broadcastPasswordChangedKick(username, meta = {}) {
        if (!username) return;
        const payload = {
            type: 'PASSWORD_CHANGED',
            username,
            changedBy: meta.changedBy || username,
            authVersion: Number(meta.authVersion) || 1,
            passwordHashFingerprint: meta.passwordHashFingerprint || '',
            passwordChangedAt: meta.passwordChangedAt || new Date().toISOString(),
            envMode: STOCKMS_ENV_MODE,
            senderId: STOCKMS_TAB_ID,
            ts: Date.now(),
            nonce: Math.random().toString(36).slice(2, 8)
        };
        try { globalBcChannel?.postMessage(payload); } catch (e) { }
        try { localStorage.setItem(PASSWORD_KICK_KEY, JSON.stringify(payload)); } catch (e) { }
    }

    async function forceLogoutDueToPasswordChange(targetUsername, info = {}) {
        const session = getSession();
        if (!session || session.username !== targetUsername) return false;
        if (isHandlingPasswordKick) return false;
        isHandlingPasswordKick = true;
        try {
            if (cloudSyncTimer) {
                clearTimeout(cloudSyncTimer);
                cloudSyncTimer = null;
            }
            tabActiveFactoryId = null;
            if (unsubscribeFactorySnap) {
                try { unsubscribeFactorySnap(); } catch (e) { }
                unsubscribeFactorySnap = null;
            }
            if (unsubscribeAuditLogsSnap) {
                try { unsubscribeAuditLogsSnap(); } catch (e) { }
                unsubscribeAuditLogsSnap = null;
            }
            if (unsubscribeSelfUserSnap) {
                try { unsubscribeSelfUserSnap(); } catch (e) { }
                unsubscribeSelfUserSnap = null;
            }
            try { await publishUserPresence(false); } catch (e) { }
            stopPresenceHeartbeat();
            if (fbAuth) {
                try { await fbAuth.signOut(); } catch (e) { }
            }
            ['firstTimeSetupModal', 'changePasswordModal', 'adminUserManagerModal', 'adminCompareModal',
                'adminAuditLogsModal', 'onlineUsersModal', 'qcPendingReminderModal', 'filterPaperModal', 'buildingDegreeManagerModal', 'stockmsSeamlessHostFrame',
                'dailyReportModal', 'stockLayoutModal',
                'masterSetupModal', 'auditReportModal', 'qcAnomalyModal', 'customQcParamModal', 'vizExpandModal', 'dispatchedAgingModal'].forEach(id => {
                    document.getElementById(id)?.classList.add('hidden');
                });
            try { document.body.style.overflow = ''; } catch (e) { }
            document.querySelectorAll('.stockms-modal-backdrop').forEach(el => el.classList.add('hidden'));

            clearSession(targetUsername);
            let otherUserInLocal = false;
            try {
                const remRaw = localStorage.getItem(SESSION_STORAGE_KEY);
                if (remRaw) {
                    const rem = JSON.parse(remRaw);
                    if (rem && rem.username && rem.username !== targetUsername) otherUserInLocal = true;
                }
            } catch (e) { }
            if (!otherUserInLocal) {
                clearWorkingLocalStorage();
            }
            triggerHostPageReload();

            if (isFrontendPage()) {
                if (typeof window.onStockMSLogout === 'function') {
                    window.onStockMSLogout({ silent: true, reason: 'password_changed' });
                }
                const loginPwd = document.getElementById('login-password');
                if (loginPwd) loginPwd.value = '';
            } else {
                document.body.classList.add('stockms-locked');
                showLoginOverlay();
                const loginPwd = document.getElementById('loginPassword');
                if (loginPwd) loginPwd.value = '';
            }

            const isSelf = !!info.isSelf;
            const actor = String(info.changedBy || '').trim();
            const whoText = isSelf
                ? `รหัสผ่านใหม่ของบัญชี <b>${escapeHtml(targetUsername)}</b> ถูกบันทึกและซิงค์ลงฐานข้อมูลเรียบร้อยแล้ว`
                : (actor && actor !== targetUsername
                    ? `บัญชี <b>${escapeHtml(targetUsername)}</b> ถูกเปลี่ยนรหัสผ่านโดย <b>${escapeHtml(actor)}</b>`
                    : `บัญชี <b>${escapeHtml(targetUsername)}</b> มีการเปลี่ยนรหัสผ่านจากหน้าจอหรืออุปกรณ์อื่น`);

            if (typeof Swal !== 'undefined') {
                setTimeout(() => {
                    Swal.fire({
                        icon: isSelf ? 'success' : 'warning',
                        title: isSelf ? 'เปลี่ยนรหัสผ่านสำเร็จ — กรุณาเข้าสู่ระบบใหม่' : 'รหัสผ่านถูกเปลี่ยนแปลงแล้ว',
                        html: `<div class="text-sm text-left space-y-2">
                            <p>${whoText}</p>
                            <p class="font-bold text-rose-700">ระบบได้ออกจากระบบของบัญชี <b>${escapeHtml(targetUsername)}</b> ในทุกหน้าจอที่ล็อกอินอยู่โดยอัตโนมัติ กรุณาเข้าสู่ระบบใหม่ด้วยรหัสผ่านล่าสุด</p>
                        </div>`,
                        confirmButtonText: 'รับทราบและเข้าสู่ระบบใหม่',
                        confirmButtonColor: isFrontendPage() ? '#1B3B2B' : '#2563eb',
                        allowOutsideClick: false
                    });
                }, 60);
            } else {
                alert('รหัสผ่านถูกเปลี่ยนแปลงแล้ว กรุณาเข้าสู่ระบบใหม่ด้วยรหัสผ่านล่าสุด');
            }
            return true;
        } finally {
            setTimeout(() => { isHandlingPasswordKick = false; }, 600);
        }
    }

    function subscribeSelfUserSecurityRealtime() {
        if (unsubscribeSelfUserSnap) {
            try { unsubscribeSelfUserSnap(); } catch (e) { }
            unsubscribeSelfUserSnap = null;
        }
        const s = getSession();
        if (!s || !s.username) return;
        if (!fbDb || !fbAuth?.currentUser) return;

        const myUsername = s.username;
        const myAuthVer = Number(s.authVersion) || 1;
        const myPwdFp = s.passwordHashFingerprint || '';
        const myPwdChangedMs = Date.parse(s.passwordChangedAt || '0') || 0;
        let baselineCaptured = false;
        let baseVer = myAuthVer;
        let baseFp = myPwdFp;
        let baseChangedMs = myPwdChangedMs;
        let selfHealAttempted = false;

        unsubscribeSelfUserSnap = fbDb.collection('users').doc(myUsername).onSnapshot(async (doc) => {
            if (isHandlingPasswordKick) return;
            if (!doc.exists) {
                // Ignore transient IndexedDB cache miss before initial server snapshot arrives
                if (!baselineCaptured && doc.metadata && doc.metadata.fromCache) {
                    return;
                }
                // On initial login before baseline is captured, attempt to self-provision missing seed user doc once
                if (!baselineCaptured && !selfHealAttempted && fbAuth?.currentUser) {
                    selfHealAttempted = true;
                    try { await fbAuth.currentUser.getIdToken(true); } catch (e) { }
                    const healed = await ensureCloudUserDocExists(myUsername);
                    if (healed) return;
                }
                forceLogoutDueToPasswordChange(myUsername, { changedBy: 'ผู้ดูแลระบบ' });
                return;
            }
            const d = doc.data() || {};
            const reg = getLocalUsersRegistry();
            reg[myUsername] = { ...(reg[myUsername] || {}), ...d };
            saveLocalUsersRegistry(reg);

            if (d.active === false) {
                forceLogoutDueToPasswordChange(myUsername, { changedBy: 'ผู้ดูแลระบบ' });
                return;
            }
            const cloudVer = Number(d.authVersion) || 1;
            const cloudFp = getPasswordFingerprint(d.passwordHash);
            const cloudChangedMs = Date.parse(d.passwordChangedByUserAt || '0') || 0;

            if (!baselineCaptured) {
                baselineCaptured = true;
                // Only kick on initial snapshot if Admin explicitly bumped authVersion beyond this session
                if (cloudVer > myAuthVer) {
                    forceLogoutDueToPasswordChange(myUsername, { changedBy: 'ผู้ดูแลระบบ' });
                    return;
                }
                // Latch Firestore's current doc state as baseline so stale mirror hashes never cause a login bounce loop
                baseVer = Math.max(myAuthVer, cloudVer);
                baseFp = cloudFp || myPwdFp;
                baseChangedMs = Math.max(myPwdChangedMs, cloudChangedMs);
                return;
            }

            const verBumped = cloudVer > baseVer;
            const hashChanged = Boolean(baseFp && cloudFp && cloudFp !== baseFp);
            const tsBumped = Boolean(cloudChangedMs > 0 && baseChangedMs > 0 && cloudChangedMs > baseChangedMs + 1000);
            if (verBumped || hashChanged || tsBumped) {
                forceLogoutDueToPasswordChange(myUsername, { changedBy: 'ผู้ดูแลระบบหรือผู้ใช้งานอื่น' });
            }
        }, async (err) => {
            if (isHandlingPasswordKick) return;
            if (err && err.code === 'permission-denied') {
                // Retry once after refreshing ID token in case first-login token propagation lagged
                if (!selfHealAttempted && fbAuth?.currentUser) {
                    selfHealAttempted = true;
                    try {
                        await fbAuth.currentUser.getIdToken(true);
                        const healed = await ensureCloudUserDocExists(myUsername);
                        if (healed) {
                            subscribeSelfUserSecurityRealtime();
                            return;
                        }
                    } catch (e) { }
                }
                forceLogoutDueToPasswordChange(myUsername, { changedBy: 'ผู้ดูแลระบบ' });
            }
        });
    }

    function getActiveFactoryId() {
        const s = getSession();
        if (!s) return null;
        if (s.role === 'admin' || s.role === 'manager') {
            return s.activeFactory || DEFAULT_FACTORY_ID;
        }
        return s.username;
    }

    // =========================================================================
    // 5. FIREBASE AUTH + FIRESTORE USER SYNC
    // =========================================================================
    async function authenticateFirebaseUser(username, plainPassword, authVersion, localRecord) {
        if (!fbAuth) return { ok: false, uid: null, mode: 'local', resolvedAuthVersion: authVersion || 1 };
        const authPass = deriveFirebaseAuthSecret(username, plainPassword);
        const preferredVer = Number(authVersion) || 1;
        let lastErrCode = 'auth/failed';

        const trySignInVersion = async (ver, modeLabel) => {
            const email = buildAuthEmail(username, ver);
            try {
                const cred = await fbAuth.signInWithEmailAndPassword(email, authPass);
                if (!fbDb) {
                    return { ok: true, uid: cred.user.uid, mode: modeLabel, resolvedAuthVersion: ver };
                }
                try {
                    let snap;
                    try { snap = await fbDb.collection('users').doc(username).get({ source: 'server' }); }
                    catch (sErr) { snap = await fbDb.collection('users').doc(username).get(); }
                    return {
                        ok: true,
                        uid: cred.user.uid,
                        mode: modeLabel,
                        resolvedAuthVersion: ver,
                        cloudUserDoc: snap.exists ? snap.data() : null
                    };
                } catch (readErr) {
                    // If this .vN credential was revoked (e.g. superseded by a newer .vN on another device), keep probing!
                    if (readErr && readErr.code === 'permission-denied') {
                        try { await fbAuth.signOut(); } catch (e) { }
                        return { revoked: true };
                    }
                    return { ok: true, uid: cred.user.uid, mode: modeLabel, resolvedAuthVersion: ver };
                }
            } catch (signErr) {
                lastErrCode = signErr?.code || lastErrCode;
                if (signErr?.code === 'auth/too-many-requests') {
                    return { fatalError: 'auth/too-many-requests' };
                }
                return null;
            }
        };

        // 1) Try local preferred version first
        const firstTry = await trySignInVersion(preferredVer, 'email');
        if (firstTry?.ok) return firstTry;
        if (firstTry?.fatalError) return { ok: false, uid: null, mode: 'local', error: firstTry.fatalError };

        // 2) Probe bounded rotated .vN versions (newest +3 upward, then max 6 downward)
        const probeSet = [];
        for (let v = preferredVer + 3; v > preferredVer; v--) probeSet.push(v);
        for (let v = preferredVer - 1; v >= Math.max(1, preferredVer - 6); v--) probeSet.push(v);
        for (const ver of probeSet) {
            const probeRes = await trySignInVersion(ver, 'email-versioned');
            if (probeRes?.ok) return probeRes;
            if (probeRes?.fatalError) return { ok: false, uid: null, mode: 'local', error: probeRes.fatalError };
        }

        // 3) First ever login for seeded accounts or verified local accounts: auto-provision Firebase Auth user
        const seedSpec = SEED_USERS_SPEC.find(u => u.username === username);
        const matchesSeed = !!(seedSpec && seedSpec.plain === plainPassword);
        const matchesLocal = !!(localRecord && localRecord.salt && hashPasswordWithSalt(plainPassword, localRecord.salt) === localRecord.passwordHash);
        if (matchesSeed || matchesLocal) {
            const targetEmail = buildAuthEmail(username, preferredVer);
            try {
                const cred = await fbAuth.createUserWithEmailAndPassword(targetEmail, authPass);
                try { await cred.user.getIdToken(true); } catch (e) { }
                return { ok: true, uid: cred.user.uid, mode: 'email', resolvedAuthVersion: preferredVer };
            } catch (createErr) {
                console.info('Cloud auth provision fallback:', createErr.code || 'skipped');
            }
        }

        return { ok: false, uid: null, mode: 'local', error: lastErrCode || 'auth/failed' };
    }

    async function ensureSeedUsersInFirestore() {
        if (!fbDb || !fbAuth || !fbAuth.currentUser) return;
        const reg = getLocalUsersRegistry();
        const session = getSession();
        const secAuth = (session && session.role === 'admin') ? getSecondaryAuth() : null;

        for (const spec of SEED_USERS_SPEC) {
            const uDoc = reg[spec.username];
            let provisionedUid = '';
            // When Admin logs in, also ensure all 5 initial Email/Password Auth accounts exist in Firebase Authentication
            if (secAuth) {
                try {
                    const cred = await secAuth.createUserWithEmailAndPassword(
                        buildAuthEmail(spec.username, uDoc.authVersion || 1),
                        deriveFirebaseAuthSecret(spec.username, spec.plain)
                    );
                    provisionedUid = cred.user?.uid || '';
                    await secAuth.signOut();
                } catch (e) {
                    // auth/email-already-in-use is expected when already created
                }
            }
            try {
                const ref = fbDb.collection('users').doc(spec.username);
                const snap = await ref.get();
                if (!snap.exists) {
                    await ref.set({
                        username: uDoc.username,
                        displayName: uDoc.displayName,
                        role: uDoc.role,
                        salt: uDoc.salt,
                        passwordHash: uDoc.passwordHash,
                        authVersion: uDoc.authVersion || 1,
                        authEmail: buildAuthEmail(spec.username, uDoc.authVersion || 1),
                        authUid: spec.username === (session?.username) ? fbAuth.currentUser.uid : provisionedUid,
                        active: true,
                        createdAt: uDoc.createdAt,
                        updatedAt: new Date().toISOString(),
                        createdBy: 'system'
                    });
                }
            } catch (e) {
                // Non-admin user won't have write access for other accounts under strict rules, which is expected
            }
        }
    }

    function clonePayloadSnapshot(payload) {
        if (!payload || typeof payload !== 'object') return null;
        try {
            const snap = {
                username: payload.username || '',
                factoryName: payload.factoryName || payload.username || '',
                initialized: !!payload.initialized,
                updatedAt: payload.updatedAt || new Date().toISOString(),
                ...(payload._dirtyOffline ? { _dirtyOffline: true } : {})
            };
            TENANT_KEYS.forEach(k => {
                if (payload[k] !== undefined) {
                    snap[k] = JSON.parse(JSON.stringify(payload[k]));
                }
            });
            return snap;
        } catch (e) {
            return null;
        }
    }

    function readLocalAuditLogs() {
        try {
            const arr = JSON.parse(localStorage.getItem(LOCAL_AUDIT_LOGS_KEY) || '[]');
            return Array.isArray(arr) ? arr : [];
        } catch (e) {
            return [];
        }
    }

    function saveLocalAuditLogs(logs) {
        const trimmed = (Array.isArray(logs) ? logs : [])
            .sort((a, b) => Date.parse(b.timestamp || '0') - Date.parse(a.timestamp || '0'))
            .slice(0, MAX_LOCAL_AUDIT_LOGS);
        try {
            localStorage.setItem(LOCAL_AUDIT_LOGS_KEY, JSON.stringify(trimmed));
        } catch (e) {
            try {
                localStorage.setItem(LOCAL_AUDIT_LOGS_KEY, JSON.stringify(trimmed.slice(0, 80)));
            } catch (e2) { }
        }
        return trimmed;
    }

    function upsertLocalAuditLog(entry) {
        if (!entry || !entry.id) return readLocalAuditLogs();
        const logs = readLocalAuditLogs();
        const idx = logs.findIndex(x => x.id === entry.id);
        if (idx >= 0) logs[idx] = { ...logs[idx], ...entry };
        else logs.unshift(entry);
        return saveLocalAuditLogs(logs);
    }

    function openCacheIDB() {
        if (typeof indexedDB === 'undefined') return Promise.resolve(null);
        return new Promise((resolve) => {
            try {
                const req = indexedDB.open(IDB_CACHE_NAME, 2);
                req.onupgradeneeded = (ev) => {
                    const db = ev.target.result;
                    if (!db.objectStoreNames.contains('tenants')) db.createObjectStore('tenants');
                    if (!db.objectStoreNames.contains('snapshots')) db.createObjectStore('snapshots');
                    if (!db.objectStoreNames.contains('factoryChunks')) db.createObjectStore('factoryChunks');
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(null);
            } catch (e) { resolve(null); }
        });
    }

    async function idbGetFactoryChunkMap(factoryId) {
        const out = {};
        try {
            const db = await openCacheIDB();
            if (!db || !db.objectStoreNames.contains('factoryChunks')) return out;
            const prefix = `${factoryId}::`;
            await new Promise((resolve) => {
                try {
                    const tx = db.transaction('factoryChunks', 'readonly');
                    const store = tx.objectStore('factoryChunks');
                    const req = store.openCursor();
                    req.onsuccess = (ev) => {
                        const cursor = ev.target.result;
                        if (!cursor) { resolve(); return; }
                        const k = String(cursor.key || '');
                        if (k.startsWith(prefix)) {
                            out[k.slice(prefix.length)] = cursor.value;
                        }
                        cursor.continue();
                    };
                    req.onerror = () => resolve();
                } catch (e) { resolve(); }
            });
        } catch (e) { }
        return out;
    }

    async function idbSyncFactoryChunks(factoryId, putList, deleteIds) {
        try {
            const db = await openCacheIDB();
            if (!db || !db.objectStoreNames.contains('factoryChunks')) return false;
            return await new Promise((resolve) => {
                try {
                    const tx = db.transaction('factoryChunks', 'readwrite');
                    const store = tx.objectStore('factoryChunks');
                    (putList || []).forEach(c => {
                        if (c && c.chunkId) {
                            store.put({
                                chunkId: c.chunkId,
                                chunkIndex: Number(c.chunkIndex) || 0,
                                hash: c.hash || '',
                                transactions: Array.isArray(c.transactions) ? c.transactions : []
                            }, `${factoryId}::${c.chunkId}`);
                        }
                    });
                    (deleteIds || []).forEach(cid => {
                        if (cid) store.delete(`${factoryId}::${cid}`);
                    });
                    tx.oncomplete = () => resolve(true);
                    tx.onerror = () => resolve(false);
                } catch (e) { resolve(false); }
            });
        } catch (e) { return false; }
    }

    async function idbGet(storeName, key) {
        try {
            const db = await openCacheIDB();
            if (!db) return null;
            return await new Promise((resolve) => {
                try {
                    const tx = db.transaction(storeName, 'readonly');
                    const req = tx.objectStore(storeName).get(key);
                    req.onsuccess = () => resolve(req.result ?? null);
                    req.onerror = () => resolve(null);
                } catch (e) { resolve(null); }
            });
        } catch (e) { return null; }
    }

    async function idbPut(storeName, key, val) {
        try {
            const db = await openCacheIDB();
            if (!db) return false;
            return await new Promise((resolve) => {
                try {
                    const tx = db.transaction(storeName, 'readwrite');
                    tx.objectStore(storeName).put(val, key);
                    tx.oncomplete = () => resolve(true);
                    tx.onerror = () => resolve(false);
                } catch (e) { resolve(false); }
            });
        } catch (e) { return false; }
    }

    async function idbDelete(storeName, key) {
        try {
            const db = await openCacheIDB();
            if (!db) return false;
            return await new Promise((resolve) => {
                try {
                    const tx = db.transaction(storeName, 'readwrite');
                    tx.objectStore(storeName).delete(key);
                    tx.oncomplete = () => resolve(true);
                    tx.onerror = () => resolve(false);
                } catch (e) { resolve(false); }
            });
        } catch (e) { return false; }
    }

    function purgeLegacyLocalStorageBloat() {
        try {
            const toDelete = [];
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (!k) continue;
                if (k.startsWith(TENANT_PREFIX) && !k.endsWith('::__meta')) {
                    toDelete.push(k);
                } else if (k === LOCAL_SNAPSHOTS_KEY) {
                    toDelete.push(k);
                }
            }
            toDelete.forEach(k => {
                try { localStorage.removeItem(k); } catch (e) { }
            });
        } catch (e) { }
    }

    function saveLocalSnapshotPair(logId, target, beforePayload, afterPayload) {
        if (!logId || (!beforePayload && !afterPayload)) return;
        const rec = {
            logId,
            target: target || '',
            savedAt: new Date().toISOString(),
            before: beforePayload ? clonePayloadSnapshot(beforePayload) : null,
            after: afterPayload ? clonePayloadSnapshot(afterPayload) : null
        };
        memorySnapshotsMap[logId] = rec;
        const keys = Object.keys(memorySnapshotsMap);
        if (keys.length > MAX_MEMORY_SNAPSHOTS) {
            keys.sort((a, b) => Date.parse(memorySnapshotsMap[b].savedAt || '0') - Date.parse(memorySnapshotsMap[a].savedAt || '0'))
                .slice(MAX_MEMORY_SNAPSHOTS)
                .forEach(oldId => { delete memorySnapshotsMap[oldId]; });
        }
        idbPut('snapshots', logId, rec).catch(() => { });
        try { localStorage.removeItem(LOCAL_SNAPSHOTS_KEY); } catch (e) { }
    }

    function buildPayloadFromCompactSnapshot(metaObj, txsArr, fallbackTarget) {
        if (!metaObj || typeof metaObj !== 'object') return null;
        return {
            username: metaObj.username || fallbackTarget || '',
            factoryName: metaObj.factoryName || metaObj.username || fallbackTarget || '',
            initialized: metaObj.initialized !== false,
            updatedAt: metaObj.updatedAt || new Date().toISOString(),
            liquor_transactions: Array.isArray(txsArr) ? txsArr : [],
            tank_config: metaObj.tank_config || {},
            active_tanks: metaObj.active_tanks || { high: null, deg40: null, nextHigh: null, next40: null },
            planning_data: metaObj.planning_data || { highSupply: 0, highUsage: 0, deg40Usage: 0, deg35Usage: 0, deg30Usage: 0, deg28Usage: 0 },
            custom_tanks: (Array.isArray(metaObj.custom_tanks) && metaObj.custom_tanks.length) ? metaObj.custom_tanks : JSON.parse(JSON.stringify(UNIFIED_DEFAULT_TANKS)),
            custom_buildings: metaObj.custom_buildings || JSON.parse(JSON.stringify(UNIFIED_DEFAULT_BUILDINGS)),
            custom_degree_groups: normalizeDegreeGroups(metaObj.custom_degree_groups),
            global_settings: metaObj.global_settings || { cap40: 1568000, cap35: 1568000, cap30: 1568000, cap28: 1568000, cap70: 0 },
            tank_settings_history: Array.isArray(metaObj.tank_settings_history) ? metaObj.tank_settings_history : [],
            custom_qc_limits: metaObj.custom_qc_limits || {},
            filter_paper_data: normalizeFilterPaperData(metaObj.filter_paper_data)
        };
    }

    async function fetchTargetedChunksByPrefix(docRef, prefix, knownCount) {
        const parts = [];
        const chunksCol = docRef.collection('chunks');
        const cnt = Number(knownCount);
        if (cnt > 0) {
            const snaps = await Promise.all(
                Array.from({ length: cnt }, (_, i) => chunksCol.doc(`${prefix}${i}`).get().catch(() => null))
            );
            snaps.forEach((s, i) => {
                if (s && s.exists) {
                    const cd = s.data() || {};
                    parts.push({ idx: Number(cd.chunkIndex ?? i) || 0, txs: Array.isArray(cd.transactions) ? cd.transactions : [] });
                }
            });
            return parts;
        }
        if (typeof firebase !== 'undefined' && firebase.firestore?.FieldPath) {
            try {
                const docId = firebase.firestore.FieldPath.documentId();
                const qSnap = await chunksCol.where(docId, '>=', prefix).where(docId, '<', prefix + '\uf8ff').get();
                qSnap.forEach(doc => {
                    const cd = doc.data() || {};
                    parts.push({ idx: Number(cd.chunkIndex) || 0, txs: Array.isArray(cd.transactions) ? cd.transactions : [] });
                });
                return parts;
            } catch (e) { }
        }
        return parts;
    }

    async function loadSnapshotPayload(logEntry, mode = 'after') {
        if (!logEntry) return null;
        const memRec = memorySnapshotsMap[logEntry.id];
        if (memRec && memRec[mode]) {
            return clonePayloadSnapshot(memRec[mode]);
        }
        const idbRec = await idbGet('snapshots', logEntry.id);
        if (idbRec && idbRec[mode]) {
            return clonePayloadSnapshot(idbRec[mode]);
        }
        const d = (logEntry.details && typeof logEntry.details === 'object') ? logEntry.details : {};
        const metaKey = mode === 'before' ? 'beforeMeta' : 'afterMeta';
        const txsKey = mode === 'before' ? 'beforeTxs' : 'afterTxs';
        const countKey = mode === 'before' ? 'snapChunkCountBefore' : 'snapChunkCountAfter';
        if (d[metaKey]) {
            if (Array.isArray(d[txsKey])) {
                return buildPayloadFromCompactSnapshot(d[metaKey], d[txsKey], logEntry.target);
            }
            if (d.txDelta && typeof d.txDelta === 'object' && logEntry.target) {
                try {
                    const livePayload = readTenantLocalPayload(logEntry.target);
                    const baseTxs = Array.isArray(livePayload?.liquor_transactions)
                        ? JSON.parse(JSON.stringify(livePayload.liquor_transactions))
                        : [];
                    const map = new Map(baseTxs.map(t => [String(t.id), t]));
                    const delta = d.txDelta;
                    if (mode === 'before') {
                        (delta.addedTxs || []).forEach(t => map.delete(String(t.id)));
                        (delta.removedTxs || []).forEach(t => map.set(String(t.id), t));
                        (delta.modifiedBefore || []).forEach(t => map.set(String(t.id), t));
                    } else {
                        (delta.removedTxs || []).forEach(t => map.delete(String(t.id)));
                        (delta.addedTxs || []).forEach(t => map.set(String(t.id), t));
                        (delta.modifiedAfter || []).forEach(t => map.set(String(t.id), t));
                    }
                    return buildPayloadFromCompactSnapshot(d[metaKey], Array.from(map.values()), logEntry.target);
                } catch (e) { }
            }
            if (fbDb && fbAuth?.currentUser && logEntry.target) {
                const prefix = `snap_${logEntry.id}_${mode === 'before' ? 'b' : 'a'}_`;
                try {
                    const parts = await fetchTargetedChunksByPrefix(
                        fbDb.collection('factories').doc(logEntry.target),
                        prefix,
                        d[countKey]
                    );
                    if (parts.length > 0) {
                        parts.sort((a, b) => a.idx - b.idx);
                        const allTxs = parts.reduce((acc, p) => acc.concat(p.txs), []);
                        return buildPayloadFromCompactSnapshot(d[metaKey], allTxs, logEntry.target);
                    }
                } catch (e) { }
            }
            return buildPayloadFromCompactSnapshot(d[metaKey], [], logEntry.target);
        }
        return null;
    }

    function compactPlanningForCloud(rawPlan) {
        const plan = (rawPlan && typeof rawPlan === 'object') ? JSON.parse(JSON.stringify(rawPlan)) : {};
        const fe = plan.frontendMeta;
        if (fe && typeof fe === 'object' && fe.days && typeof fe.days === 'object') {
            const cleanedDays = {};
            Object.entries(fe.days).forEach(([k, d]) => {
                if (!d || typeof d !== 'object') return;
                const copy = { ...d };
                delete copy.indexExtras;
                if (copy.distillation && typeof copy.distillation === 'object') {
                    const dc = { ...copy.distillation };
                    delete dc._sourceBatches;
                    copy.distillation = dc;
                }
                if (copy.blending && typeof copy.blending === 'object') {
                    const bc = { ...copy.blending };
                    delete bc.exactLedger;
                    copy.blending = bc;
                }
                cleanedDays[k] = copy;
            });
            fe.days = cleanedDays;
        }
        return plan;
    }

    function stripTxsForSnapshotMeta(payload) {
        if (!payload) return null;
        const planCopy = compactPlanningForCloud(payload.planning_data || { highSupply: 0, highUsage: 0, deg40Usage: 0, deg35Usage: 0, deg30Usage: 0, deg28Usage: 0 });
        if (planCopy.frontendMeta && typeof planCopy.frontendMeta === 'object') {
            planCopy.frontendMeta = { ...planCopy.frontendMeta, days: {} };
        }
        return {
            username: payload.username || '',
            factoryName: payload.factoryName || payload.username || '',
            initialized: !!payload.initialized,
            updatedAt: payload.updatedAt || new Date().toISOString(),
            tank_config: payload.tank_config || {},
            active_tanks: payload.active_tanks || { high: null, deg40: null, nextHigh: null, next40: null },
            planning_data: planCopy,
            custom_tanks: Array.isArray(payload.custom_tanks) ? payload.custom_tanks : [],
            custom_buildings: payload.custom_buildings || {},
            custom_degree_groups: normalizeDegreeGroups(payload.custom_degree_groups),
            global_settings: payload.global_settings || {},
            tank_settings_history: Array.isArray(payload.tank_settings_history) ? payload.tank_settings_history.slice(-150) : [],
            custom_qc_limits: payload.custom_qc_limits || {},
            filter_paper_data: normalizeFilterPaperData(payload.filter_paper_data)
        };
    }

    function updateAdminLogsBadgeUI() {
        document.querySelectorAll('.stockms-admin-logs-badge').forEach(el => {
            if (unreadAdminLogsCount > 0) {
                el.textContent = unreadAdminLogsCount > 99 ? '99+' : String(unreadAdminLogsCount);
                el.classList.remove('hidden');
            } else {
                el.textContent = '0';
                el.classList.add('hidden');
            }
        });
    }

    function showAdminRealtimeToast(logEntry) {
        if (!logEntry) return;
        const session = getSession();
        if (!session || session.role !== 'admin') return;
        document.getElementById('stockmsRealtimeLogToast')?.remove();
        const toast = document.createElement('div');
        toast.id = 'stockmsRealtimeLogToast';
        toast.className = 'stockms-realtime-toast';
        const lbl = (logEntry.details && typeof logEntry.details === 'object' && logEntry.details.actionLabel) ? logEntry.details.actionLabel : logEntry.action;
        const sum = (logEntry.details && typeof logEntry.details === 'object' && logEntry.details.summaryText) ? logEntry.details.summaryText : (typeof logEntry.details === 'string' ? logEntry.details : '');
        toast.innerHTML = `
            <div class="flex items-start justify-between gap-2">
                <div class="flex items-start gap-2.5 min-w-0">
                    <span class="stockms-live-dot mt-1.5"></span>
                    <div class="min-w-0">
                        <div class="text-[11px] font-black text-blue-700">กิจกรรมใหม่แบบ Real-Time • ${escapeHtml(logEntry.actor || '-')}</div>
                        <div class="text-xs font-extrabold text-slate-900 truncate">${escapeHtml(lbl)} (${escapeHtml(logEntry.target || '-')})</div>
                        ${sum ? `<div class="text-[11px] text-slate-600 line-clamp-2 mt-0.5">${escapeHtml(sum)}</div>` : ''}
                    </div>
                </div>
                <button type="button" onclick="this.closest('#stockmsRealtimeLogToast')?.remove()" class="text-slate-400 hover:text-slate-600 text-xs px-1"><i class="fas fa-times"></i></button>
            </div>
            <div class="mt-2 flex justify-end gap-1.5">
                <button type="button" onclick="this.closest('#stockmsRealtimeLogToast')?.remove(); window.StockMSUI.openAdminLogsModal();" class="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[10px] font-bold">ดู Log / ย้อนข้อมูล</button>
            </div>
        `;
        document.body.appendChild(toast);
        setTimeout(() => { toast.remove(); }, 6500);
    }

    function handleIncomingAuditLog(logEntry, showToast = false) {
        if (!logEntry || !logEntry.id) return;
        upsertLocalAuditLog(logEntry);
        const session = getSession();
        if (!session || session.role !== 'admin') return;
        const modal = document.getElementById('adminAuditLogsModal');
        const isModalOpen = !!modal && !modal.classList.contains('hidden');
        if (isModalOpen) {
            renderAdminLogsModal();
        } else if (showToast) {
            unreadAdminLogsCount++;
            updateAdminLogsBadgeUI();
            showAdminRealtimeToast(logEntry);
        }
    }

    async function writeAuditLog(action, target, detailsInput) {
        const session = getSession();
        if (!session) return null;
        const logId = `log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const timestamp = new Date().toISOString();
        const actor = session.username;
        const targetId = target || session.username;
        const isStruct = !!(detailsInput && typeof detailsInput === 'object' && !Array.isArray(detailsInput) && ('category' in detailsInput || 'beforePayload' in detailsInput || 'afterPayload' in detailsInput || 'summaryText' in detailsInput));

        const beforePayload = isStruct && detailsInput.beforePayload ? clonePayloadSnapshot(detailsInput.beforePayload) : null;
        const afterPayload = isStruct && detailsInput.afterPayload ? clonePayloadSnapshot(detailsInput.afterPayload) : null;
        const canRollback = !!(isStruct && detailsInput.canRollback && (beforePayload || afterPayload));

        let txBefore = null, txAfter = null, volBefore = null, volAfter = null;
        if (beforePayload) {
            const ab = computeFactoryAnalytics(beforePayload);
            txBefore = ab.txCount;
            volBefore = ab.totalVol;
        }
        if (afterPayload) {
            const aa = computeFactoryAnalytics(afterPayload);
            txAfter = aa.txCount;
            volAfter = aa.totalVol;
        }

        const localDetails = isStruct ? {
            category: detailsInput.category || 'auth',
            actionLabel: detailsInput.actionLabel || action,
            summaryText: detailsInput.summaryText || '',
            sourceApp: detailsInput.sourceApp || (isFrontendPage() ? 'Frontend' : 'StockMS'),
            canRollback,
            txCountBefore: txBefore,
            txCountAfter: txAfter,
            volBefore,
            volAfter,
            ...(detailsInput.extra || {})
        } : (detailsInput || {});

        const logEntry = {
            id: logId,
            actor,
            target: targetId,
            action,
            timestamp,
            details: localDetails
        };

        if (canRollback) {
            saveLocalSnapshotPair(logId, targetId, beforePayload, afterPayload);
        }
        upsertLocalAuditLog(logEntry);

        try {
            globalBcChannel?.postMessage({ type: 'AUDIT_LOG_CREATED', logEntry });
        } catch (e) { }
        handleIncomingAuditLog(logEntry, false);

        if (fbDb && fbAuth && fbAuth.currentUser) {
            const isAutoSaveLog = Boolean(isStruct && detailsInput?.autoSave);
            const nowMs = Date.now();
            const skipCloudAutoAudit = isAutoSaveLog
                && targetId
                && (nowMs - (lastAutoSaveAuditAtByFactory[targetId] || 0)) < 180000;
            if (isReadOnlySession() && localDetails?.category !== 'auth') {
                return logEntry;
            }
            if (skipCloudAutoAudit) {
                return logEntry;
            }
            if (isAutoSaveLog && targetId) {
                lastAutoSaveAuditAtByFactory[targetId] = nowMs;
            }
            try {
                let cloudDetails;
                if (isStruct) {
                    cloudDetails = {
                        category: String(localDetails.category || 'auth').slice(0, 40),
                        actionLabel: String(localDetails.actionLabel || action).slice(0, 120),
                        summaryText: String(localDetails.summaryText || '').slice(0, 800),
                        sourceApp: String(localDetails.sourceApp || (isFrontendPage() ? 'Frontend' : 'StockMS')).slice(0, 32),
                        canRollback,
                        txCountBefore: txBefore,
                        txCountAfter: txAfter,
                        volBefore,
                        volAfter,
                        ...(detailsInput.extra && Array.isArray(detailsInput.extra.affectedTxIds) ? { affectedTxIds: detailsInput.extra.affectedTxIds.slice(0, 20) } : {})
                    };
                    if (canRollback) {
                        const bTxs = Array.isArray(beforePayload?.liquor_transactions) ? beforePayload.liquor_transactions : [];
                        const aTxs = Array.isArray(afterPayload?.liquor_transactions) ? afterPayload.liquor_transactions : [];
                        if (beforePayload) cloudDetails.beforeMeta = stripTxsForSnapshotMeta(beforePayload);
                        if (afterPayload) cloudDetails.afterMeta = stripTxsForSnapshotMeta(afterPayload);
                        if (bTxs.length + aTxs.length <= 300) {
                            if (beforePayload) cloudDetails.beforeTxs = bTxs;
                            if (afterPayload) cloudDetails.afterTxs = aTxs;
                        } else {
                            // Compact 1-write delta rollback (eliminates 60-160 snap_* chunk writes per edit/delete!)
                            const bMap = new Map(bTxs.map(t => [String(t.id), t]));
                            const aMap = new Map(aTxs.map(t => [String(t.id), t]));
                            const removedTxs = bTxs.filter(t => !aMap.has(String(t.id)));
                            const addedTxs = aTxs.filter(t => !bMap.has(String(t.id)));
                            const modifiedBefore = [];
                            const modifiedAfter = [];
                            aTxs.forEach(t => {
                                const old = bMap.get(String(t.id));
                                if (old && JSON.stringify(old) !== JSON.stringify(t)) {
                                    modifiedBefore.push(old);
                                    modifiedAfter.push(t);
                                }
                            });
                            const deltaCount = removedTxs.length + addedTxs.length + modifiedBefore.length;
                            if (deltaCount <= 250) {
                                cloudDetails.txDelta = { removedTxs, addedTxs, modifiedBefore, modifiedAfter };
                            } else {
                                // Huge bulk op (e.g. full import): keep full snapshot in local IDB without burning cloud quota
                                cloudDetails.canRollback = false;
                                delete cloudDetails.beforeMeta;
                                delete cloudDetails.afterMeta;
                            }
                        }
                    }
                    // Strip any undefined keys recursively and guard Firestore 1MB doc limit
                    cloudDetails = JSON.parse(JSON.stringify(cloudDetails));
                    if (JSON.stringify(cloudDetails).length > 760000) {
                        delete cloudDetails.beforeTxs;
                        delete cloudDetails.afterTxs;
                        if (JSON.stringify(cloudDetails).length > 760000) {
                            cloudDetails.canRollback = false;
                            delete cloudDetails.beforeMeta;
                            delete cloudDetails.afterMeta;
                        }
                    }
                } else {
                    cloudDetails = typeof detailsInput === 'string'
                        ? detailsInput.slice(0, 1900)
                        : JSON.parse(JSON.stringify(detailsInput || {}));
                }
                await withCloudTimeout(fbDb.collection('auditLogs').doc(logId).set({
                    actor,
                    target: targetId,
                    action,
                    timestamp,
                    details: cloudDetails
                }), 8000, 'audit-timeout');
                trackQuotaOp({ writes: 1 });
                // Cap cloud rollback chunk retention to newest MAX_CLOUD_ROLLBACK_LOGS logs per target
                if (canRollback && targetId && (cloudDetails.snapChunkCountBefore || cloudDetails.snapChunkCountAfter)) {
                    const targetRollbackLogs = readLocalAuditLogs()
                        .filter(l => l.target === targetId && l.details && l.details.canRollback && (l.details.snapChunkCountBefore || l.details.snapChunkCountAfter || l.details.beforeMeta))
                        .sort((a, b) => Date.parse(b.timestamp || '0') - Date.parse(a.timestamp || '0'));
                    if (targetRollbackLogs.length > MAX_CLOUD_ROLLBACK_LOGS) {
                        const fCol = fbDb.collection('factories').doc(targetId).collection('chunks');
                        const docIdField = (typeof firebase !== 'undefined' && firebase.firestore?.FieldPath) ? firebase.firestore.FieldPath.documentId() : null;
                        for (const oldLog of targetRollbackLogs.slice(MAX_CLOUD_ROLLBACK_LOGS)) {
                            const oldPrefix = `snap_${oldLog.id}_`;
                            if (docIdField) {
                                fCol.where(docIdField, '>=', oldPrefix).where(docIdField, '<', oldPrefix + '\uf8ff').get()
                                    .then(qSnap => Promise.all(qSnap.docs.map(d => d.ref.delete())))
                                    .catch(() => { });
                            }
                        }
                    }
                }
            } catch (e) { /* Ignore audit cloud error when offline/restricted */ }
        }
        return logEntry;
    }

    // =========================================================================
    // 6. STRICT MULTI-TENANT STORAGE + FIRESTORE CHUNK SYNC
    // =========================================================================
    function isDefaultBlendingTank(tankId) {
        if (!tankId) return false;
        const str = String(tankId).trim();
        return str === 'ถังปรุงสุรา 1' || str === 'ถังปรุงสุรา 2' ||
            str.startsWith('ถังปรุงสุรา') || str.startsWith('ถังปรุง') || str.includes('ปรุงสุรา');
    }

    function isBottlingBufferTank(tankId) {
        if (!tankId) return false;
        const s = String(tankId).trim();
        return s.startsWith('รอบรรจุ') || s.includes('รอบรรจุ') || s.includes('ส่งบรรจุ') || s.includes('จ่ายบรรจุ')
            || ['2301', '2302', '2303', '2304', '2319'].some(id => s === id || s.startsWith(id));
    }
    window.isBottlingBufferTank = isBottlingBufferTank;

    function isGhostInjectedBlendingTank(t) {
        if (!t || !isDefaultBlendingTank(t.id)) return false;
        return t.b === 'Building_High' && Number(t.cap) === 513000 && (t.zone === 'High Zone 3' || t.type === 'High');
    }

    function ensureReferencedTanksInList(customTanks, txs) {
        const rawBase = (Array.isArray(customTanks) && customTanks.length > 0)
            ? customTanks.map(t => ({ ...t }))
            : JSON.parse(JSON.stringify(UNIFIED_DEFAULT_TANKS));
        // Strip legacy auto-injected ghost blending tanks mistakenly dropped into Building_High (513,000 L)
        const baseList = rawBase.filter(t => !isGhostInjectedBlendingTank(t));
        if (!Array.isArray(txs) || !txs.length) return baseList;
        const known = new Set(baseList.map(t => String(t.id).trim()));
        txs.forEach(tx => {
            const tid = String(tx?.tankId || '').trim();
            if (!tid || known.has(tid) || isDefaultBlendingTank(tid)) return;
            known.add(tid);
            if (isBottlingBufferTank(tid)) {
                baseList.push({
                    id: tid,
                    b: 'Building_111',
                    cap: (tid.startsWith('2301') || tid.startsWith('2302')) ? 9000 : ((tid.startsWith('2303') || tid.startsWith('2304')) ? 10500 : 16000),
                    zone: '40Deg Zone 1',
                    type: '40Deg',
                    isAutoBottlingBuffer: true
                });
            } else if (tid.includes('/111') || tid.startsWith('21')) {
                baseList.push({ id: tid, b: 'Building_111', cap: 112000, zone: '40Deg Zone 1', type: '40Deg' });
            } else if (tid.includes('/110')) {
                baseList.push({ id: tid, b: 'Building_110', cap: 112000, zone: 'High Zone 2', type: 'High' });
            } else {
                baseList.push({ id: tid, b: 'Building_High', cap: 513000, zone: 'High Zone 3', type: 'High' });
            }
        });
        return baseList;
    }
    window.ensureReferencedTanksInList = ensureReferencedTanksInList;

    function getDefaultFactoryPayload(factoryUsername, factoryDisplayName) {
        return {
            username: factoryUsername,
            factoryName: factoryDisplayName || factoryUsername,
            initialized: false,
            updatedAt: new Date().toISOString(),
            liquor_transactions: [],
            tank_config: {},
            active_tanks: { high: null, deg40: null, nextHigh: null, next40: null },
            planning_data: { highSupply: 0, highUsage: 0, deg40Usage: 0, deg35Usage: 0, deg30Usage: 0, deg28Usage: 0 },
            custom_tanks: JSON.parse(JSON.stringify(UNIFIED_DEFAULT_TANKS)),
            custom_buildings: JSON.parse(JSON.stringify(UNIFIED_DEFAULT_BUILDINGS)),
            custom_degree_groups: normalizeDegreeGroups(null),
            global_settings: { cap40: 1568000, cap35: 1568000, cap30: 1568000, cap28: 1568000, cap70: 0 },
            tank_settings_history: [],
            custom_qc_limits: {},
            filter_paper_data: getDefaultFilterPaperData()
        };
    }

    function readTenantLocalPayload(factoryId) {
        if (!factoryId) return getDefaultFactoryPayload('', '');
        if (memoryTenantPayloads[factoryId]) {
            const cloned = clonePayloadSnapshot(memoryTenantPayloads[factoryId]);
            if (cloned) {
                cloned.liquor_transactions = dedupeTransactionsById(cloned.liquor_transactions);
                cloned.custom_tanks = ensureReferencedTanksInList(cloned.custom_tanks, cloned.liquor_transactions);
                return cloned;
            }
        }
        try {
            if (localStorage.getItem(WORKING_OWNER_KEY) === factoryId) {
                return readWorkingPayload(factoryId);
            }
        } catch (e) { }

        const reg = getLocalUsersRegistry();
        const userMeta = reg[factoryId];
        const base = getDefaultFactoryPayload(factoryId, userMeta ? userMeta.displayName : factoryId);
        let hasAnyTenantKey = false;

        TENANT_KEYS.forEach(k => {
            const raw = localStorage.getItem(`${TENANT_PREFIX}${factoryId}::${k}`);
            if (raw !== null) {
                hasAnyTenantKey = true;
                try {
                    base[k] = JSON.parse(raw);
                } catch (e) { }
            }
        });
        const metaRaw = localStorage.getItem(`${TENANT_PREFIX}${factoryId}::__meta`);
        if (metaRaw) {
            try {
                const meta = JSON.parse(metaRaw);
                base.initialized = !!meta.initialized;
                base.updatedAt = meta.updatedAt || base.updatedAt;
                if (meta.factoryName) base.factoryName = meta.factoryName;
                if (meta.dirtyOffline) base._dirtyOffline = true;
            } catch (e) { }
        } else if (hasAnyTenantKey && Array.isArray(base.liquor_transactions) && base.liquor_transactions.length > 0) {
            base.initialized = true;
        }
        base.liquor_transactions = dedupeTransactionsById(base.liquor_transactions);
        base.custom_tanks = ensureReferencedTanksInList(base.custom_tanks, base.liquor_transactions);
        return base;
    }

    function writeTenantLocalPayload(factoryId, payload) {
        if (!factoryId || !payload) return Promise.resolve();
        const cloned = clonePayloadSnapshot(payload) || payload;
        memoryTenantPayloads[factoryId] = cloned;
        const p = idbPut('tenants', factoryId, cloned).catch(() => { });
        try {
            localStorage.setItem(`${TENANT_PREFIX}${factoryId}::__meta`, JSON.stringify({
                initialized: !!payload.initialized,
                factoryName: payload.factoryName || factoryId,
                updatedAt: payload.updatedAt || new Date().toISOString(),
                dirtyOffline: !!payload._dirtyOffline
            }));
        } catch (e) { }
        return p;
    }

    function setWorkingKeySafe(key, serialized) {
        try {
            localStorage.setItem(key, serialized);
        } catch (e) {
            // Reclaim space from legacy duplicate caches & snapshots and retry once
            purgeLegacyLocalStorageBloat();
            try {
                const logs = readLocalAuditLogs();
                if (logs.length > 25) saveLocalAuditLogs(logs.slice(0, 25));
            } catch (e2) { }
            try {
                localStorage.setItem(key, serialized);
            } catch (e3) {
                // Remove stale localStorage value so readWorkingPayload falls back to fresh memoryTenantPayloads/IDB
                try { localStorage.removeItem(key); } catch (e4) { }
                console.warn('Working localStorage quota warning for', key, e3);
            }
        }
    }

    function applyPayloadToWorkingLocalStorage(payload, explicitFactoryId) {
        purgeLegacyLocalStorageBloat();
        const ownerId = explicitFactoryId || payload?.username || '';
        if (ownerId) {
            try {
                localStorage.setItem(WORKING_OWNER_KEY, ownerId);
                localStorage.setItem(GLOBAL_WORKING_OWNER_KEY, `${GROUP_ID}::${ownerId}`);
            } catch (e) { }
        }
        TENANT_KEYS.forEach(k => {
            try {
                if (payload && payload[k] !== undefined) {
                    setWorkingKeySafe(k, JSON.stringify(payload[k]));
                } else {
                    localStorage.removeItem(k);
                }
            } catch (e) { }
        });
    }

    function clearWorkingLocalStorage() {
        try {
            localStorage.removeItem(WORKING_OWNER_KEY);
            const gOwner = localStorage.getItem(GLOBAL_WORKING_OWNER_KEY) || '';
            if (!gOwner || gOwner.startsWith(`${GROUP_ID}::`)) {
                localStorage.removeItem(GLOBAL_WORKING_OWNER_KEY);
            }
        } catch (e) { }
        TENANT_KEYS.forEach(k => {
            try { localStorage.removeItem(k); } catch (e) { }
        });
    }

    // Immediate synchronous pre-hydration in <head> before inline body <script> reads localStorage
    (function preHydrateBeforeBodyScripts() {
        try {
            purgeLegacyLocalStorageBloat();
            const activeId = getActiveFactoryId();
            if (!activeId) {
                clearWorkingLocalStorage();
            } else if (localStorage.getItem(WORKING_OWNER_KEY) !== activeId) {
                clearWorkingLocalStorage();
            }
        } catch (e) { /* Ignore storage restrictions */ }
    })();

    function readWorkingPayload(factoryId) {
        const reg = getLocalUsersRegistry();
        const meta = reg[factoryId] || {};
        const prevMetaRaw = localStorage.getItem(`${TENANT_PREFIX}${factoryId}::__meta`);
        let prevInit = false;
        try { prevInit = !!(JSON.parse(prevMetaRaw || '{}').initialized); } catch (e) { }

        const out = {
            username: factoryId,
            factoryName: meta.displayName || factoryId,
            initialized: prevInit,
            updatedAt: new Date().toISOString()
        };
        const memFallback = memoryTenantPayloads[factoryId] || null;
        let workingOwner = null;
        let globalWorkingOwner = null;
        let prevMetaUpdatedAt = '';
        try {
            workingOwner = localStorage.getItem(WORKING_OWNER_KEY);
            globalWorkingOwner = localStorage.getItem(GLOBAL_WORKING_OWNER_KEY);
            prevMetaUpdatedAt = JSON.parse(prevMetaRaw || '{}').updatedAt || '';
        } catch (e) { }
        const globalOwnerMatches = !globalWorkingOwner || globalWorkingOwner === `${GROUP_ID}::${factoryId}`;
        const canReadSharedWorking = globalOwnerMatches && (!workingOwner || workingOwner === factoryId);
        const memTs = Date.parse(memFallback?.updatedAt || '0') || 0;
        const metaTs = Date.parse(prevMetaUpdatedAt || '0') || 0;
        const preferMemOverLocal = Boolean(memFallback && (isFrontendPage() || memTs >= metaTs));
        TENANT_KEYS.forEach(k => {
            if (preferMemOverLocal && memFallback && memFallback[k] !== undefined) {
                out[k] = JSON.parse(JSON.stringify(memFallback[k]));
                return;
            }
            const raw = canReadSharedWorking ? localStorage.getItem(k) : null;
            if (raw !== null) {
                try { out[k] = JSON.parse(raw); } catch (e) { out[k] = null; }
            } else if (memFallback && memFallback[k] !== undefined) {
                out[k] = JSON.parse(JSON.stringify(memFallback[k]));
            }
        });
        if (!preferMemOverLocal && (!Array.isArray(out.liquor_transactions) || out.liquor_transactions.length === 0) && Array.isArray(memFallback?.liquor_transactions) && memFallback.liquor_transactions.length > 0) {
            out.liquor_transactions = JSON.parse(JSON.stringify(memFallback.liquor_transactions));
        }
        if (!Array.isArray(out.liquor_transactions)) out.liquor_transactions = [];
        out.liquor_transactions = dedupeTransactionsById(out.liquor_transactions);
        if (!out.tank_config) out.tank_config = {};
        if (!out.active_tanks) out.active_tanks = { high: null, deg40: null, nextHigh: null, next40: null };
        if (!out.planning_data) out.planning_data = { highSupply: 0, highUsage: 0, deg40Usage: 0, deg35Usage: 0, deg30Usage: 0, deg28Usage: 0 };
        if (!Array.isArray(out.custom_tanks) || !out.custom_tanks.length) out.custom_tanks = JSON.parse(JSON.stringify(UNIFIED_DEFAULT_TANKS));
        if (!out.custom_buildings) out.custom_buildings = JSON.parse(JSON.stringify(UNIFIED_DEFAULT_BUILDINGS));
        out.custom_degree_groups = normalizeDegreeGroups(out.custom_degree_groups);
        if (!out.global_settings) out.global_settings = { cap40: 1568000, cap35: 1568000, cap30: 1568000, cap28: 1568000, cap70: 0 };
        if (!Array.isArray(out.tank_settings_history)) out.tank_settings_history = [];
        if (!out.custom_qc_limits) out.custom_qc_limits = {};
        out.filter_paper_data = normalizeFilterPaperData(out.filter_paper_data);
        out.custom_tanks = ensureReferencedTanksInList(out.custom_tanks, out.liquor_transactions);
        out.initialized = Boolean(
            prevInit
            || out.liquor_transactions.length > 0
            || Object.keys(out.tank_config).length > 0
            || out.tank_settings_history.length > 0
            || (out.filter_paper_data.items && out.filter_paper_data.items.length > 0)
            || (out.filter_paper_data.history && out.filter_paper_data.history.length > 0)
        );
        return out;
    }

    // =========================================================================
    // FILTER PAPER STOCK & PREVENTIVE REPLACEMENT ENGINE (Multi-Machine + Multi-Brand)
    // =========================================================================
    function getDefaultFilterPaperData() {
        return {
            version: 1,
            items: [],
            machines: [
                {
                    id: 'fp_m1',
                    name: 'เครื่องกรองที่ 1',
                    active: true,
                    sheetsPerChange: 40,
                    recipe: [],
                    lastChangedAt: null,
                    lastRateLitersPerSheet: 0,
                    notes: ''
                }
            ],
            alerts: {
                preventiveThresholdPct: 85,
                fallbackRatedVolumePerChange: 0
            },
            history: []
        };
    }

    function normalizeFilterPaperData(raw) {
        const def = getDefaultFilterPaperData();
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return def;
        const items = Array.isArray(raw.items) ? raw.items.filter(Boolean).map((it, idx) => ({
            id: String(it.id || `fp_item_${idx + 1}`).trim(),
            brand: String(it.brand || '').trim(),
            model: String(it.model || '').trim(),
            unitPrice: Math.max(0, Number(it.unitPrice) || 0),
            stockQty: Math.max(0, Number(it.stockQty) || 0),
            minStock: Math.max(0, Number(it.minStock) || 0),
            unitLabel: String(it.unitLabel || 'แผ่น').trim() || 'แผ่น',
            notes: String(it.notes || '').trim(),
            updatedAt: it.updatedAt || null
        })) : [];

        const rawMachines = Array.isArray(raw.machines) && raw.machines.length > 0 ? raw.machines : def.machines;
        const machines = rawMachines.filter(Boolean).map((m, idx) => {
            const recipe = Array.isArray(m.recipe)
                ? m.recipe.filter(r => r && r.itemId && (Number(r.qty) || 0) > 0).map(r => ({
                    itemId: String(r.itemId).trim(),
                    qty: Math.max(1, Math.round(Number(r.qty) || 0))
                }))
                : [];
            const recipeSum = recipe.reduce((s, r) => s + r.qty, 0);
            return {
                id: String(m.id || `fp_m${idx + 1}`).trim(),
                name: String(m.name || `เครื่องกรองที่ ${idx + 1}`).trim() || `เครื่องกรองที่ ${idx + 1}`,
                active: m.active !== false,
                sheetsPerChange: Math.max(1, Math.round(Number(m.sheetsPerChange) || recipeSum || 40)),
                recipe,
                lastChangedAt: m.lastChangedAt || null,
                lastRateLitersPerSheet: Math.max(0, Number(m.lastRateLitersPerSheet) || 0),
                notes: String(m.notes || '').trim()
            };
        });

        const rawAlerts = (raw.alerts && typeof raw.alerts === 'object') ? raw.alerts : {};
        const alerts = {
            preventiveThresholdPct: Math.min(100, Math.max(50, Number(rawAlerts.preventiveThresholdPct) || 85)),
            fallbackRatedVolumePerChange: Math.max(0, Number(rawAlerts.fallbackRatedVolumePerChange) || 0)
        };

        const history = Array.isArray(raw.history) ? raw.history.filter(Boolean).map((h, idx) => {
            const itemsUsed = Array.isArray(h.itemsUsed) ? h.itemsUsed.filter(Boolean).map(u => {
                const qty = Math.max(0, Number(u.qty) || 0);
                const unitPrice = Math.max(0, Number(u.unitPrice) || 0);
                return {
                    itemId: String(u.itemId || ''),
                    brand: String(u.brand || ''),
                    model: String(u.model || ''),
                    qty,
                    unitPrice,
                    lineCost: Number(u.lineCost !== undefined ? u.lineCost : (qty * unitPrice)) || 0
                };
            }) : [];
            const totalSheets = Math.max(0, Number(h.totalSheets !== undefined ? h.totalSheets : itemsUsed.reduce((s, u) => s + u.qty, 0)) || 0);
            const filteredVolume = Math.max(0, Number(h.filteredVolume) || 0);
            const totalCost = Math.max(0, Number(h.totalCost !== undefined ? h.totalCost : itemsUsed.reduce((s, u) => s + u.lineCost, 0)) || 0);
            const rateLitersPerSheet = h.rateLitersPerSheet !== undefined
                ? Math.max(0, Number(h.rateLitersPerSheet) || 0)
                : (totalSheets > 0 ? filteredVolume / totalSheets : 0);
            const costPerLiter = h.costPerLiter !== undefined
                ? Math.max(0, Number(h.costPerLiter) || 0)
                : (filteredVolume > 0 ? totalCost / filteredVolume : 0);
            return {
                id: String(h.id || `fp_cy_${idx + 1}`),
                changedAt: h.changedAt || new Date().toISOString(),
                prevChangedAt: h.prevChangedAt || null,
                machineId: String(h.machineId || machines[0]?.id || 'fp_m1'),
                machineName: String(h.machineName || 'เครื่องกรองที่ 1'),
                itemsUsed,
                totalSheets,
                filteredVolume: Number(filteredVolume.toFixed(3)),
                rateLitersPerSheet: Number(rateLitersPerSheet.toFixed(2)),
                totalCost: Number(totalCost.toFixed(2)),
                costPerLiter: Number(costPerLiter.toFixed(4)),
                note: String(h.note || '').trim(),
                operator: String(h.operator || '').trim()
            };
        }).sort((a, b) => (Date.parse(b.changedAt || '0') || 0) - (Date.parse(a.changedAt || '0') || 0)) : [];

        return { version: 1, items, machines, alerts, history };
    }

    function parseTxEventMsForFilterPaper(tx) {
        if (!tx) return 0;
        const dStr = String(tx.date || '').trim();
        const cStr = String(tx.createdAt || '').trim();
        if (dStr.length > 10) {
            const p = Date.parse(dStr);
            if (!Number.isNaN(p)) return p;
        }
        if (dStr && cStr && cStr.slice(0, 10) === dStr) {
            const pc = Date.parse(cStr);
            if (!Number.isNaN(pc)) return pc;
        }
        if (dStr) {
            const pd = Date.parse(`${dStr}T12:00:00`);
            if (!Number.isNaN(pd)) return pd;
        }
        if (cStr) {
            const pc = Date.parse(cStr);
            if (!Number.isNaN(pc)) return pc;
        }
        return 0;
    }

    function computeFilteredVolumeForWindow(txs, startMs, endMs) {
        if (!Array.isArray(txs) || !txs.length) return 0;
        const hi = Number(endMs) || Date.now();
        const lo = Number(startMs) || 0;
        let total = 0;
        for (const tx of txs) {
            const tU = String(tx?.type || '').toUpperCase();
            if (tU !== 'BLEND_IN') continue;
            const vol = parseFloat(tx.volume ?? tx.vol ?? 0) || 0;
            if (vol <= 0) continue;
            const ms = parseTxEventMsForFilterPaper(tx);
            if (ms > lo && ms <= hi) total += vol;
        }
        return total;
    }

    function computeFilterPaperMetrics(payload) {
        const safePayload = payload || {};
        const fp = normalizeFilterPaperData(safePayload.filter_paper_data);
        const txs = Array.isArray(safePayload.liquor_transactions) ? safePayload.liquor_transactions : [];
        const nowMs = Date.now();

        const items = fp.items.map(it => {
            const stockQty = Math.max(0, Number(it.stockQty) || 0);
            const minStock = Math.max(0, Number(it.minStock) || 0);
            const unitPrice = Math.max(0, Number(it.unitPrice) || 0);
            const isLowStock = minStock > 0 && stockQty <= minStock;
            return {
                ...it,
                stockQty,
                minStock,
                unitPrice,
                stockValue: Number((stockQty * unitPrice).toFixed(2)),
                isLowStock
            };
        });

        const totalStockQty = items.reduce((s, it) => s + it.stockQty, 0);
        const totalStockValue = items.reduce((s, it) => s + it.stockValue, 0);
        const lowStockItems = items.filter(it => it.isLowStock);

        const totalFilteredVolume = fp.history.reduce((s, h) => s + (Number(h.filteredVolume) || 0), 0);
        const totalSheetsUsed = fp.history.reduce((s, h) => s + (Number(h.totalSheets) || 0), 0);
        const totalCost = fp.history.reduce((s, h) => s + (Number(h.totalCost) || 0), 0);
        const avgRateLitersPerSheet = totalSheetsUsed > 0 ? (totalFilteredVolume / totalSheetsUsed) : 0;
        const latestRateEntry = fp.history.find(h => (Number(h.rateLitersPerSheet) || 0) > 0);
        const latestRateLitersPerSheet = latestRateEntry ? Number(latestRateEntry.rateLitersPerSheet) : 0;
        const costPerLiter = totalFilteredVolume > 0 ? (totalCost / totalFilteredVolume) : 0;

        const activeMachines = fp.machines.filter(m => m.active !== false);
        const activeMachineCount = Math.max(1, activeMachines.length || fp.machines.length || 1);
        const d7Ms = nowMs - 7 * 86400000;
        const d30Ms = nowMs - 30 * 86400000;
        const recent7BlendAll = computeFilteredVolumeForWindow(txs, d7Ms, nowMs);
        const recent30BlendAll = recent7BlendAll > 0 ? recent7BlendAll : computeFilteredVolumeForWindow(txs, d30Ms, nowMs);
        const allBlendAll = recent30BlendAll > 0 ? recent30BlendAll : computeFilteredVolumeForWindow(txs, 0, nowMs);

        const warnPct = fp.alerts.preventiveThresholdPct || 85;
        const machines = fp.machines.map(m => {
            const lastCycle = fp.history.find(h => h.machineId === m.id) || null;
            const prevIso = m.lastChangedAt || lastCycle?.changedAt || null;
            const prevMs = prevIso ? (Date.parse(prevIso) || 0) : 0;
            const rawWindowVol = prevMs > 0
                ? computeFilteredVolumeForWindow(txs, prevMs, nowMs)
                : allBlendAll;
            const volumeSinceLastChange = m.active !== false
                ? Number((rawWindowVol / activeMachineCount).toFixed(2))
                : 0;
            const benchmarkRate = m.lastRateLitersPerSheet > 0
                ? m.lastRateLitersPerSheet
                : (lastCycle && lastCycle.rateLitersPerSheet > 0
                    ? lastCycle.rateLitersPerSheet
                    : (avgRateLitersPerSheet > 0 ? avgRateLitersPerSheet : 0));
            const targetCycleVolume = benchmarkRate > 0
                ? Number((benchmarkRate * m.sheetsPerChange).toFixed(2))
                : (fp.alerts.fallbackRatedVolumePerChange > 0 ? fp.alerts.fallbackRatedVolumePerChange : 0);
            const usagePct = (m.active !== false && targetCycleVolume > 0)
                ? Number(((volumeSinceLastChange / targetCycleVolume) * 100).toFixed(1))
                : 0;
            let preventiveStatus = 'ok';
            if (m.active !== false && targetCycleVolume > 0) {
                if (usagePct >= 100) preventiveStatus = 'due';
                else if (usagePct >= warnPct) preventiveStatus = 'warn';
            }
            const remainingRatedVolume = targetCycleVolume > 0
                ? Number(Math.max(0, targetCycleVolume - volumeSinceLastChange).toFixed(1))
                : 0;
            return {
                ...m,
                lastCycle,
                prevChangedAt: prevIso,
                volumeSinceLastChange,
                benchmarkRate: Number(benchmarkRate.toFixed(2)),
                targetCycleVolume,
                remainingRatedVolume,
                usagePct,
                preventiveStatus
            };
        });

        const preventiveDueMachines = machines.filter(m => m.active !== false && (m.preventiveStatus === 'warn' || m.preventiveStatus === 'due'));
        return {
            data: fp,
            items,
            machines,
            activeMachineCount,
            history: fp.history,
            totalStockQty: Number(totalStockQty.toFixed(0)),
            totalStockValue: Number(totalStockValue.toFixed(2)),
            lowStockItems,
            lowStockCount: lowStockItems.length,
            preventiveDueMachines,
            preventiveDueCount: preventiveDueMachines.length,
            latestRateLitersPerSheet: Number(latestRateLitersPerSheet.toFixed(2)),
            avgRateLitersPerSheet: Number(avgRateLitersPerSheet.toFixed(2)),
            totalFilteredVolume: Number(totalFilteredVolume.toFixed(2)),
            totalSheetsUsed,
            totalCost: Number(totalCost.toFixed(2)),
            costPerLiter: Number(costPerLiter.toFixed(4)),
            alertCount: lowStockItems.length + preventiveDueMachines.length
        };
    }

    async function persistFilterPaperMutation(nextData, logAction, actionLabel, summaryText) {
        if (isReadOnlySession()) {
            notifyReadOnlyBlocked();
            throw new Error('บัญชีผู้จัดการมีสิทธิ์ดูข้อมูลอย่างเดียว (Read-Only)');
        }
        const factoryId = getActiveFactoryId();
        if (!factoryId) return null;
        const normalized = normalizeFilterPaperData(nextData);
        const beforePayload = clonePayloadSnapshot(readTenantLocalPayload(factoryId));
        try { localStorage.setItem('filter_paper_data', JSON.stringify(normalized)); } catch (e) { }
        const afterPayload = readWorkingPayload(factoryId);
        afterPayload.filter_paper_data = normalized;
        afterPayload.initialized = true;
        afterPayload.updatedAt = new Date().toISOString();
        writeTenantLocalPayload(factoryId, afterPayload);
        applyPayloadToWorkingLocalStorage(afterPayload, factoryId);

        if (logAction) {
            await writeAuditLog(logAction, factoryId, {
                category: 'data',
                actionLabel: actionLabel || 'อัปเดตข้อมูลกระดาษกรอง',
                summaryText: summaryText || 'บันทึกข้อมูลกระดาษกรอง',
                beforePayload,
                afterPayload,
                canRollback: true
            });
        }
        saveFactoryToCloudNow(factoryId, afterPayload);
        triggerHostPageReload();
        refreshMobileShellData();
        refreshFilterPaperBadges();
        return computeFilterPaperMetrics(afterPayload);
    }

    const StockMSFilterPaperEngine = {
        getDefault: getDefaultFilterPaperData,
        getDefaults: getDefaultFilterPaperData,
        normalize: normalizeFilterPaperData,
        getData: (explicitFactoryId) => {
            const fId = explicitFactoryId || getActiveFactoryId();
            if (!fId) return getDefaultFilterPaperData();
            return normalizeFilterPaperData(readWorkingPayload(fId).filter_paper_data);
        },
        setData: (nextData, opts = {}) => {
            if (isReadOnlySession()) {
                notifyReadOnlyBlocked();
                return StockMSFilterPaperEngine.getData(opts?.factoryId);
            }
            const normalized = normalizeFilterPaperData(nextData);
            try { localStorage.setItem('filter_paper_data', JSON.stringify(normalized)); } catch (e) { }
            const fId = opts?.factoryId || getActiveFactoryId();
            if (fId) {
                const payload = readWorkingPayload(fId);
                payload.filter_paper_data = normalized;
                payload.initialized = true;
                payload.updatedAt = new Date().toISOString();
                writeTenantLocalPayload(fId, payload);
                if (!opts?.silent) scheduleCloudSync();
            }
            refreshFilterPaperBadges();
            return normalized;
        },
        computeMetrics: (explicitPayload) => {
            if (explicitPayload) return computeFilterPaperMetrics(explicitPayload);
            const fId = getActiveFactoryId();
            return computeFilterPaperMetrics(fId ? readWorkingPayload(fId) : {});
        },
        upsertItem: async (itemInput) => {
            const fId = getActiveFactoryId();
            if (!fId) throw new Error('ไม่พบรหัสโรงงานที่ใช้งาน');
            const fp = normalizeFilterPaperData(readWorkingPayload(fId).filter_paper_data);
            const brand = String(itemInput?.brand || '').trim();
            const model = String(itemInput?.model || '').trim();
            if (!brand || !model) throw new Error('กรุณาระบุยี่ห้อและรุ่นกระดาษกรอง');
            const unitPrice = Math.max(0, Number(itemInput.unitPrice) || 0);
            const stockQty = Math.max(0, Math.round(Number(itemInput.stockQty) || 0));
            const minStock = Math.max(0, Math.round(Number(itemInput.minStock) || 0));
            const notes = String(itemInput.notes || '').trim();
            const itemId = String(itemInput.id || `fp_item_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`).trim();
            const idx = fp.items.findIndex(x => x.id === itemId);
            const rec = { id: itemId, brand, model, unitPrice, stockQty, minStock, unitLabel: 'แผ่น', notes, updatedAt: new Date().toISOString() };
            if (idx >= 0) fp.items[idx] = rec;
            else fp.items.push(rec);
            return await persistFilterPaperMutation(fp, 'FILTER_PAPER_STOCK_SAVE', 'บันทึกสต็อกกระดาษกรอง', `${idx >= 0 ? 'แก้ไข' : 'เพิ่ม'}กระดาษกรอง ${brand} รุ่น ${model} (คงเหลือ ${stockQty.toLocaleString()} แผ่น, ราคา ${unitPrice.toLocaleString()} บ./แผ่น)`);
        },
        adjustStock: async (itemId, addQty, note) => {
            const fId = getActiveFactoryId();
            if (!fId) throw new Error('ไม่พบรหัสโรงงาน');
            const fp = normalizeFilterPaperData(readWorkingPayload(fId).filter_paper_data);
            const it = fp.items.find(x => x.id === itemId);
            if (!it) throw new Error('ไม่พบรายการกระดาษกรอง');
            const qty = Number(addQty) || 0;
            if (!qty) throw new Error('กรุณาระบุจำนวนรับเข้าสต็อก');
            const nextQty = Math.round(it.stockQty + qty);
            if (nextQty < 0) throw new Error(`สต็อกคงเหลือไม่เพียงพอ (${it.stockQty} แผ่น)`);
            it.stockQty = nextQty;
            it.updatedAt = new Date().toISOString();
            if (note) it.notes = String(note).trim();
            return await persistFilterPaperMutation(fp, 'FILTER_PAPER_STOCK_ADJUST', 'ปรับยอดสต็อกกระดาษกรอง', `${qty > 0 ? 'รับเข้า' : 'ปรับลด'} ${it.brand} ${it.model} ${Math.abs(qty).toLocaleString()} แผ่น (คงเหลือ ${nextQty.toLocaleString()} แผ่น)`);
        },
        deleteItem: async (itemId) => {
            const fId = getActiveFactoryId();
            if (!fId) throw new Error('ไม่พบรหัสโรงงาน');
            const fp = normalizeFilterPaperData(readWorkingPayload(fId).filter_paper_data);
            const target = fp.items.find(x => x.id === itemId);
            if (!target) return null;
            fp.items = fp.items.filter(x => x.id !== itemId);
            fp.machines.forEach(m => {
                m.recipe = (m.recipe || []).filter(r => r.itemId !== itemId);
            });
            return await persistFilterPaperMutation(fp, 'FILTER_PAPER_STOCK_DELETE', 'ลบรายการกระดาษกรอง', `ลบกระดาษกรอง ${target.brand} รุ่น ${target.model}`);
        },
        saveSettings: async (nextMachines, nextAlerts) => {
            const fId = getActiveFactoryId();
            if (!fId) throw new Error('ไม่พบรหัสโรงงาน');
            const fp = normalizeFilterPaperData(readWorkingPayload(fId).filter_paper_data);
            if (Array.isArray(nextMachines) && nextMachines.length > 0) {
                const prevMap = new Map(fp.machines.map(m => [m.id, m]));
                fp.machines = nextMachines.map((m, idx) => {
                    const prev = prevMap.get(m.id);
                    return {
                        id: String(m.id || `fp_m${idx + 1}`).trim(),
                        name: String(m.name || `เครื่องกรองที่ ${idx + 1}`).trim(),
                        active: m.active !== false,
                        sheetsPerChange: Math.max(1, Math.round(Number(m.sheetsPerChange) || 40)),
                        recipe: Array.isArray(m.recipe) ? m.recipe.filter(r => r && r.itemId && Number(r.qty) > 0).map(r => ({ itemId: String(r.itemId), qty: Math.round(Number(r.qty)) })) : [],
                        lastChangedAt: prev?.lastChangedAt ?? m.lastChangedAt ?? null,
                        lastRateLitersPerSheet: prev?.lastRateLitersPerSheet ?? Number(m.lastRateLitersPerSheet) ?? 0,
                        notes: String(m.notes || '').trim()
                    };
                });
            }
            if (nextAlerts && typeof nextAlerts === 'object') {
                fp.alerts = {
                    preventiveThresholdPct: Math.min(100, Math.max(50, Number(nextAlerts.preventiveThresholdPct) || 85)),
                    fallbackRatedVolumePerChange: Math.max(0, Number(nextAlerts.fallbackRatedVolumePerChange) || 0)
                };
            }
            return await persistFilterPaperMutation(fp, 'FILTER_PAPER_SETTINGS', 'ตั้งค่าเครื่องกรอง & เกณฑ์แจ้งเตือน', `อัปเดตตั้งค่าเครื่องกรอง ${fp.machines.filter(m => m.active !== false).length} เครื่อง (แจ้งเตือนล่วงหน้า ${fp.alerts.preventiveThresholdPct}%)`);
        },
        replaceCycle: async ({ machineId, changedAt, filteredVolume, itemsUsed, note }) => {
            const fId = getActiveFactoryId();
            if (!fId) throw new Error('ไม่พบรหัสโรงงาน');
            const payload = readWorkingPayload(fId);
            const fp = normalizeFilterPaperData(payload.filter_paper_data);
            const machine = fp.machines.find(m => m.id === machineId) || fp.machines[0];
            if (!machine) throw new Error('ไม่พบข้อมูลเครื่องกรอง');
            const vol = Math.max(0, Number(filteredVolume) || 0);
            if (!Array.isArray(itemsUsed) || itemsUsed.length === 0) throw new Error('กรุณาเลือกกระดาษกรองอย่างน้อย 1 รุ่น');

            const aggregatedBySku = {};
            for (const row of itemsUsed) {
                const qty = Math.round(Number(row.qty) || 0);
                if (!row.itemId || qty <= 0) continue;
                aggregatedBySku[row.itemId] = (aggregatedBySku[row.itemId] || 0) + qty;
            }
            const skuIds = Object.keys(aggregatedBySku);
            if (!skuIds.length) throw new Error('จำนวนแผ่นที่เปลี่ยนต้องมากกว่า 0 แผ่น');

            const resolvedRows = [];
            let totalSheets = 0;
            let totalCost = 0;
            for (const itemId of skuIds) {
                const sku = fp.items.find(x => x.id === itemId);
                if (!sku) throw new Error('ไม่พบรหัสกระดาษกรองในสต็อก กรุณาเพิ่มสต็อกก่อนเปลี่ยน');
                const needQty = aggregatedBySku[itemId];
                if (sku.stockQty < needQty) {
                    throw new Error(`สต็อก "${sku.brand} ${sku.model}" คงเหลือ ${sku.stockQty.toLocaleString()} แผ่น ไม่พอตัดใช้ ${needQty.toLocaleString()} แผ่น`);
                }
                const lineCost = Number((needQty * sku.unitPrice).toFixed(2));
                resolvedRows.push({
                    itemId: sku.id,
                    brand: sku.brand,
                    model: sku.model,
                    qty: needQty,
                    unitPrice: sku.unitPrice,
                    lineCost
                });
                totalSheets += needQty;
                totalCost += lineCost;
            }

            // Atomic stock deduction
            resolvedRows.forEach(r => {
                const sku = fp.items.find(x => x.id === r.itemId);
                if (sku) {
                    sku.stockQty = Math.max(0, sku.stockQty - r.qty);
                    sku.updatedAt = new Date().toISOString();
                }
            });

            const prevRate = Number(machine.lastRateLitersPerSheet) || 0;
            const prevChangedAt = machine.lastChangedAt || null;
            const changedIso = changedAt ? new Date(changedAt).toISOString() : new Date().toISOString();
            const rateLitersPerSheet = totalSheets > 0 ? Number((vol / totalSheets).toFixed(2)) : 0;
            const costPerLiter = vol > 0 ? Number((totalCost / vol).toFixed(4)) : 0;
            const session = getSession();

            const record = {
                id: `fp_cy_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                changedAt: changedIso,
                prevChangedAt,
                machineId: machine.id,
                machineName: machine.name,
                itemsUsed: resolvedRows,
                totalSheets,
                filteredVolume: Number(vol.toFixed(2)),
                rateLitersPerSheet,
                totalCost: Number(totalCost.toFixed(2)),
                costPerLiter,
                note: String(note || '').trim(),
                operator: session ? session.username : fId
            };
            machine.lastChangedAt = changedIso;
            if (rateLitersPerSheet > 0) machine.lastRateLitersPerSheet = rateLitersPerSheet;
            fp.history.unshift(record);

            const skuSummary = resolvedRows.map(r => `${r.brand} ${r.model} x${r.qty}`).join(' + ');
            const metrics = await persistFilterPaperMutation(
                fp,
                'FILTER_PAPER_CHANGE',
                'เปลี่ยนกระดาษกรอง & ตัดสต็อก',
                `${machine.name}: ใช้ ${totalSheets} แผ่น (${skuSummary}) • กรอง ${vol.toLocaleString()} L • อัตรา ${rateLitersPerSheet.toLocaleString()} L/แผ่น`
            );
            const rateDeltaPct = prevRate > 0 ? Number((((rateLitersPerSheet - prevRate) / prevRate) * 100).toFixed(1)) : null;
            return { record, metrics, prevRate, rateDeltaPct };
        },
        deleteCycle: async (cycleId) => {
            const fId = getActiveFactoryId();
            if (!fId) throw new Error('ไม่พบรหัสโรงงาน');
            const fp = normalizeFilterPaperData(readWorkingPayload(fId).filter_paper_data);
            const target = fp.history.find(h => h.id === cycleId);
            if (!target) return null;
            fp.history = fp.history.filter(h => h.id !== cycleId);
            const m = fp.machines.find(x => x.id === target.machineId);
            if (m) {
                const latestForM = fp.history.find(h => h.machineId === m.id) || null;
                m.lastChangedAt = latestForM ? latestForM.changedAt : null;
                m.lastRateLitersPerSheet = latestForM ? latestForM.rateLitersPerSheet : 0;
            }
            return await persistFilterPaperMutation(fp, 'FILTER_PAPER_CYCLE_DELETE', 'ลบบันทึกเปลี่ยนกระดาษกรอง', `ลบรอบเปลี่ยน ${target.machineName} (${target.totalSheets} แผ่น)`);
        }
    };
    window.StockMSFilterPaper = StockMSFilterPaperEngine;

    // Unified Calculation Engine (used by Mobile Hero Card + Admin Multi-Factory Comparison + Recommendations)
    function computeFactoryAnalytics(payload) {
        const txs = dedupeTransactionsById(payload.liquor_transactions);
        const customTanks = ensureReferencedTanksInList(
            (Array.isArray(payload.custom_tanks) && payload.custom_tanks.length > 0) ? payload.custom_tanks : UNIFIED_DEFAULT_TANKS,
            txs
        );
        const buildings = payload.custom_buildings || UNIFIED_DEFAULT_BUILDINGS;
        const degreeGroups = normalizeDegreeGroups(payload.custom_degree_groups);
        const tankConfig = payload.tank_config || {};
        const globalSettings = payload.global_settings || { cap40: 1568000, cap35: 1568000, cap30: 1568000, cap28: 1568000, cap70: 0 };
        const planningData = payload.planning_data || {};

        const tankStates = {};
        customTanks.forEach(t => {
            const tGroup = isBottlingBufferTank(t.id) || isDefaultBlendingTank(t.id)
                ? StockMSDegreeGroupsEngine.getByIdOrDegree('40Deg', degreeGroups)
                : StockMSDegreeGroupsEngine.resolveTankGroup(t, buildings, degreeGroups);
            tankStates[t.id] = {
                id: t.id,
                vol: 0,
                cap: Number(t.cap) || 0,
                b: t.b,
                type: tGroup.id,
                category: tGroup.category,
                defaultDeg: tGroup.degreeKey,
                agingDays: tGroup.agingDays,
                isAutoBottlingBuffer: !!t.isAutoBottlingBuffer,
                layers: []
            };
        });

        const sortedTx = [...txs].sort((a, b) => {
            const da = normalizeDateBE(a?.date || '');
            const db = normalizeDateBE(b?.date || '');
            if (da !== db) return da.localeCompare(db);
            return (Number(a?.id) || 0) - (Number(b?.id) || 0);
        });
        const now = new Date();
        const todayIso = now.toISOString().split('T')[0];
        let anchorMs = now.getTime();
        let maxValidTxMs = 0;
        sortedTx.forEach(tx => {
            const dStr = normalizeDateBE(tx?.date || '').slice(0, 10);
            if (dStr >= '2020-01-01' && dStr <= todayIso) {
                const ms = Date.parse(dStr);
                if (!isNaN(ms) && ms > maxValidTxMs) maxValidTxMs = ms;
            }
        });
        if (maxValidTxMs > 0 && (anchorMs - maxValidTxMs) > 7 * 86400000) {
            anchorMs = maxValidTxMs;
        }
        const d30Ago = new Date(anchorMs - 30 * 86400000).toISOString().split('T')[0];

        let in30d = 0;
        let out30d = 0;
        let distill30d = 0;
        let blend30d = 0;
        let blendOut30d = 0;
        let outPack30d = 0;
        let trfToBottling30d = 0;
        let prodTotal = 0;
        let outPackTotal = 0;
        let trfToBottlingTotal = 0;
        let qcTotal = 0;
        let qcIssues = 0;

        sortedTx.forEach(tx => {
            const vol = parseFloat(tx.volume) || 0;
            const tU = String(tx.type || '').toUpperCase();
            const tid = String(tx.tankId || '').trim();
            const isPackOutTx = (tU === 'OUT' || tU === 'PACK') && !isDefaultBlendingTank(tid);
            const isBottlingTrfInTx = (tU === 'TRANSFER_IN') && isBottlingBufferTank(tid);

            if (tU === 'IN' || tU === 'BLEND_IN') prodTotal += vol;
            if (isPackOutTx) outPackTotal += vol;
            if (isBottlingTrfInTx) trfToBottlingTotal += vol;

            if (tx.date >= d30Ago) {
                if (tU === 'IN' || tU === 'BLEND_IN') in30d += vol;
                if (tU === 'OUT' || tU === 'BLEND_OUT') out30d += vol;
                if (tU === 'IN') distill30d += vol;
                else if (tU === 'BLEND_IN') blend30d += vol;
                else if (tU === 'BLEND_OUT') blendOut30d += vol;
                if (isPackOutTx) outPack30d += vol;
                if (isBottlingTrfInTx) trfToBottling30d += vol;
            }
            if (tx.qcData) {
                qcTotal++;
                if (tx.qcStatus === 'ISSUE') qcIssues++;
            }

            const t = tankStates[tid];
            if (!t) return;

            if (tx.type && (tx.type.includes('IN') || tx.type === 'INITIAL_IN')) {
                t.vol += vol;
                if (tx.sourceLayers && Array.isArray(tx.sourceLayers) && tx.sourceLayers.length > 0 && tx.type !== 'BLEND_IN') {
                    tx.sourceLayers.forEach(l => {
                        const lVol = parseFloat(l.volume || l.vol || 0);
                        if (lVol > 0.0001) {
                            t.layers.push({ date: l.date || tx.date, vol: lVol, targetDegree: tx.targetDegree || l.targetDegree || null });
                        }
                    });
                } else if (vol > 0.0001) {
                    t.layers.push({ date: tx.date, vol, targetDegree: tx.targetDegree || null });
                }
            } else if (tx.type && tx.type.includes('OUT')) {
                let rem = vol;
                t.vol -= rem;
                while (rem > 0.0001 && t.layers.length > 0) {
                    if (t.layers[0].vol > rem + 0.0001) {
                        t.layers[0].vol -= rem;
                        rem = 0;
                    } else {
                        rem -= t.layers[0].vol;
                        t.layers.shift();
                    }
                }
                if (Math.abs(t.vol) < 0.001 || t.vol < 0) t.vol = 0;
            }
        });

        let totalHighCap = 0;
        let total40Cap = 0;
        let excludedHighCap = 0;
        let excluded40Cap = 0;
        let bondedCount = 0;
        let repairCount = 0;
        let activeTankCount = 0;
        const useCapChecklist = StockMSDegreeGroupsEngine.hasExplicitCapacityChecklist(customTanks, tankConfig, globalSettings);

        customTanks.forEach(t => {
            const tGroup = StockMSDegreeGroupsEngine.resolveTankGroup(t, buildings, degreeGroups);
            const cap = Number(t.cap) || 0;
            const st = tankConfig[t.id]?.status;
            const isSystemExcluded = isDefaultBlendingTank(t.id) || t.isAutoBottlingBuffer;
            if (st === 'bonded') {
                if (!isSystemExcluded) {
                    bondedCount++;
                    if (tGroup.category === 'raw') excludedHighCap += cap;
                    else excluded40Cap += cap;
                }
                return;
            }
            if (st === 'repair') {
                if (!isSystemExcluded) {
                    repairCount++;
                    if (tGroup.category === 'raw') excludedHighCap += cap;
                    else excluded40Cap += cap;
                }
                return;
            }
            if (!StockMSDegreeGroupsEngine.isTankIncludedInCapacity(t, tankConfig, globalSettings)) {
                if (!isSystemExcluded) {
                    if (tGroup.category === 'raw') excludedHighCap += cap;
                    else excluded40Cap += cap;
                }
                return;
            }
            if (tGroup.category === 'raw') totalHighCap += cap;
            else total40Cap += cap;
        });

        let v70 = 0, v40 = 0, v35 = 0, v30 = 0, v28 = 0, vOtherDeg = 0;
        let ready70 = 0, aging70 = 0;

        Object.values(tankStates).forEach(t => {
            if (tankConfig[t.id]?.status === 'bonded') return;
            if (isDefaultBlendingTank(t.id)) return;
            t.layers = t.layers.filter(l => l.vol > 0.001);
            if (t.vol > 0.5) activeTankCount++;

            const lastLayer = t.layers[t.layers.length - 1];
            const effectiveDeg = String(lastLayer?.targetDegree || t.defaultDeg || (t.category === 'raw' ? '70' : '40'));
            const effGroup = StockMSDegreeGroupsEngine.getByIdOrDegree(effectiveDeg, degreeGroups);

            if (effectiveDeg === '70' || (effGroup.category === 'raw' && effectiveDeg === t.defaultDeg)) v70 += t.vol;
            else if (effectiveDeg === '35') v35 += t.vol;
            else if (effectiveDeg === '30') v30 += t.vol;
            else if (effectiveDeg === '28') v28 += t.vol;
            else if (effectiveDeg === '40') v40 += t.vol;
            else vOtherDeg += t.vol; // Track custom non-standard finished degrees separately from 35° while keeping v40Total/vLowOther exact

            if (effGroup.category === 'raw') {
                const ageThresh = Math.max(0, Number(effGroup.agingDays) || 14);
                t.layers.forEach(l => {
                    const mDate = new Date(l.date);
                    mDate.setDate(mDate.getDate() + ageThresh);
                    if (mDate <= now) ready70 += l.vol;
                    else aging70 += l.vol;
                });
            }
        });

        const cap70 = useCapChecklist ? totalHighCap : ((globalSettings.cap70 && Number(globalSettings.cap70) > 0) ? Math.max(0, Number(globalSettings.cap70) - excludedHighCap) : totalHighCap);
        const cap40 = useCapChecklist ? total40Cap : ((globalSettings.cap40 && Number(globalSettings.cap40) > 0) ? Math.max(0, Number(globalSettings.cap40) - excluded40Cap) : total40Cap);
        const v40Total = v40 + v35 + v30 + v28 + vOtherDeg;
        const totalVol = v70 + v40Total;
        const totalCap = cap70 + cap40;
        const utilizationPct = totalCap > 0 ? (totalVol / totalCap) * 100 : 0;
        const util70Pct = cap70 > 0 ? (v70 / cap70) * 100 : 0;
        const util40Pct = cap40 > 0 ? (v40Total / cap40) * 100 : 0;
        const freeCap70 = Math.max(0, Math.round(cap70 - v70));
        const freeCap40 = Math.max(0, Math.round(cap40 - v40Total));
        const freeCapTotal = Math.max(0, Math.round(totalCap - totalVol));
        const shortfallTo95 = Math.max(0, Math.round((totalCap * 0.95) - totalVol));
        const shortfall70To95 = Math.max(0, Math.round((cap70 * 0.95) - v70));
        const shortfall40To95 = Math.max(0, Math.round((cap40 * 0.95) - v40Total));
        const qcPassRate = qcTotal > 0 ? ((qcTotal - qcIssues) / qcTotal) * 100 : 100;
        const daysLeft70 = planningData.highUsage > 0 ? Math.floor(v70 / (planningData.highUsage / 30)) : null;
        const prod30d = distill30d + blend30d;
        const pack30d = Math.max(outPack30d, trfToBottling30d);
        const packTotal = Math.max(outPackTotal, trfToBottlingTotal);
        out30d = Math.max(out30d, pack30d + blendOut30d);
        const coverageDays = pack30d > 0 ? Math.round(totalVol / (pack30d / 30)) : null;
        let pendingQc24hCount = 0;
        try { pendingQc24hCount = computePendingQcReminders(payload).overdueTotal || 0; } catch (e) { }
        const fpStats = computeFilterPaperMetrics(payload);

        return {
            username: payload.username,
            factoryName: payload.factoryName || payload.username,
            initialized: !!payload.initialized,
            updatedAt: payload.updatedAt || null,
            txCount: txs.length,
            totalVol: Math.round(totalVol),
            totalCap: Math.round(totalCap),
            cap70: Math.round(cap70),
            cap40: Math.round(cap40),
            utilizationPct: Number(utilizationPct.toFixed(2)),
            util70Pct: Number(util70Pct.toFixed(2)),
            util40Pct: Number(util40Pct.toFixed(2)),
            v70: Math.round(v70),
            v40: Math.round(v40),
            v40Total: Math.round(v40Total),
            v35: Math.round(v35),
            v30: Math.round(v30),
            v28: Math.round(v28),
            vLowOther: Math.round(v35 + v30 + v28 + vOtherDeg),
            freeCap70,
            freeCap40,
            freeCapTotal,
            shortfallTo95,
            shortfall70To95,
            shortfall40To95,
            ready70: Math.round(ready70),
            aging70: Math.round(aging70),
            bondedCount,
            repairCount,
            activeTankCount,
            totalTanks: customTanks.length,
            qcTotal,
            qcIssues,
            qcPassRate: Number(qcPassRate.toFixed(1)),
            in30d: Math.round(in30d),
            out30d: Math.round(out30d),
            distill30d: Math.round(distill30d),
            blend30d: Math.round(blend30d),
            blendOut30d: Math.round(blendOut30d),
            prod30d: Math.round(prod30d),
            prodTotal: Math.round(prodTotal),
            pack30d: Math.round(pack30d),
            packTotal: Math.round(packTotal),
            daysLeft70,
            coverageDays,
            pendingQc24hCount,
            filterPaperRateLatest: fpStats.latestRateLitersPerSheet,
            filterPaperRateAvg: fpStats.avgRateLitersPerSheet,
            filterPaperStockTotal: fpStats.totalStockQty,
            filterPaperLowStockCount: fpStats.lowStockCount,
            filterPaperPreventiveDueCount: fpStats.preventiveDueCount,
            filterPaperCostPerLiter: fpStats.costPerLiter
        };
    }

    function generateFactoryRecommendations(analytics, rankCtx) {
        const categories = [];
        let riskLevel = 'normal'; // 'normal' | 'watch' | 'critical'

        if (!analytics.initialized) {
            const setupRecs = [
                { category: 'policy', level: 'warn', text: '1) ตั้งค่าฐานข้อมูล: ให้ผู้ใช้งานโรงงาน Login เข้าสู่ระบบเพื่อ Import ไฟล์ Backup JSON หรือกดเริ่มต้นใช้งานใหม่' }
            ];
            return {
                riskLevel: 'watch',
                headline: 'โรงงานนี้ยังไม่ได้นำเข้าข้อมูลเริ่มต้นหรือตั้งค่าฐานข้อมูลแรกเข้า',
                recommendations: setupRecs,
                categories: [
                    { id: 'policy', label: 'นโยบายสต็อก & พื้นที่คลัง', icon: 'fa-warehouse', badgeCls: 'bg-blue-50 text-blue-700 border-blue-200', items: setupRecs }
                ]
            };
        }

        const cap70 = Number(analytics.cap70) || 0;
        const cap40 = Number(analytics.cap40) || 0;
        const v70 = Number(analytics.v70) || 0;
        const v40Total = Number(analytics.v40Total !== undefined ? analytics.v40Total : ((analytics.v40 || 0) + (analytics.vLowOther || 0)));
        const freeCap70 = Number(analytics.freeCap70 !== undefined ? analytics.freeCap70 : Math.max(0, cap70 - v70));
        const freeCap40 = Number(analytics.freeCap40 !== undefined ? analytics.freeCap40 : Math.max(0, cap40 - v40Total));
        const util70 = Number(analytics.util70Pct !== undefined ? analytics.util70Pct : (cap70 > 0 ? (v70 / cap70) * 100 : 0));
        const util40 = Number(analytics.util40Pct !== undefined ? analytics.util40Pct : (cap40 > 0 ? (v40Total / cap40) * 100 : 0));
        const shortfall95 = Number(analytics.shortfallTo95 !== undefined ? analytics.shortfallTo95 : Math.max(0, Math.round((analytics.totalCap * 0.95) - analytics.totalVol)));
        const shortfall70 = Number(analytics.shortfall70To95 !== undefined ? analytics.shortfall70To95 : Math.max(0, Math.round((cap70 * 0.95) - v70)));
        const shortfall40 = Number(analytics.shortfall40To95 !== undefined ? analytics.shortfall40To95 : Math.max(0, Math.round((cap40 * 0.95) - v40Total)));

        const prod30 = Number(analytics.prod30d !== undefined ? analytics.prod30d : (analytics.in30d || 0));
        const prodTot = Number(analytics.prodTotal !== undefined ? analytics.prodTotal : prod30);
        const pack30 = Number(analytics.pack30d !== undefined ? analytics.pack30d : (analytics.out30d || 0));
        const packTot = Number(analytics.packTotal !== undefined ? analytics.packTotal : pack30);
        const blend30 = Number(analytics.blend30d || 0);
        const covDays = (analytics.coverageDays !== null && analytics.coverageDays !== undefined)
            ? Number(analytics.coverageDays)
            : (pack30 > 0 ? Math.round((analytics.totalVol || 0) / (pack30 / 30)) : null);
        const pendingQc24h = Number(analytics.pendingQc24hCount || 0);

        // --- Category 1: นโยบายสต็อก & พื้นที่คลัง ---
        const policyItems = [];
        if (analytics.utilizationPct >= 95) {
            policyItems.push({ category: 'policy', level: 'ok', text: `1) นโยบายสต็อก ≥95%: ผ่านเกณฑ์ตามนโยบาย (${analytics.utilizationPct}% ของความจุรวม, เหลือพื้นที่ว่างรวม ${(analytics.freeCapTotal ?? (freeCap70 + freeCap40)).toLocaleString()} L) ควรคุมรับ-จ่ายให้สมดุลไม่เกิน Working Volume 100%` });
        } else if (analytics.utilizationPct >= 85) {
            if (riskLevel === 'normal') riskLevel = 'watch';
            policyItems.push({ category: 'policy', level: 'warn', text: `1) นโยบายสต็อก ≥95%: อยู่ที่ ${analytics.utilizationPct}% (ต่ำกว่านโยบาย 95% อยู่ ${(95 - analytics.utilizationPct).toFixed(1)}%) — ต้องเร่งเติมสต็อกเพิ่มอีก ${shortfall95.toLocaleString()} L` });
        } else {
            riskLevel = 'critical';
            policyItems.push({ category: 'policy', level: 'critical', text: `1) นโยบายสต็อก ≥95%: ต่ำกว่าเกณฑ์นโยบายมาก (${analytics.utilizationPct}%) — ขาดจากเป้า 95% อีก ${shortfall95.toLocaleString()} L (โซน 70° ${shortfall70.toLocaleString()} L / โซน 40° ${shortfall40.toLocaleString()} L)` });
        }

        policyItems.push({
            category: 'policy',
            level: (util70 < 95 || util40 < 95) ? 'warn' : 'info',
            text: `2) พื้นที่ว่างคงเหลือรายโซน: โซน 70° ว่าง ${freeCap70.toLocaleString()} L (ใช้ไป ${util70.toFixed(1)}%) • โซน 40° ว่าง ${freeCap40.toLocaleString()} L (ใช้ไป ${util40.toFixed(1)}%) — จัดสรรเติมเข้าถังให้ครบ ≥95% โดยไม่เกิน Working Volume 100%`
        });

        let covLvl = 'info';
        let covTxt = 'ยังไม่มีประวัติการบรรจุ (OUT) ในรอบ 30 วันเพื่อคำนวณระยะเวลาสำรองสินค้าสำเร็จรูป';
        if (covDays !== null) {
            if (covDays < 15) {
                covLvl = 'critical';
                riskLevel = 'critical';
                covTxt = `สต็อกรวมรองรับยอดบรรจุปัจจุบันได้เพียง ${covDays} วัน (<15 วัน) — เสี่ยงขาดส่งตลาด ต้องเพิ่มกำลังกลั่นและปรุงด่วน`;
            } else if (covDays > 120) {
                covLvl = 'warn';
                if (riskLevel === 'normal') riskLevel = 'watch';
                covTxt = `สต็อกรวมรองรับการบรรจุสูงถึง ${covDays} วัน (>120 วัน) — ควรเร่งระบาย/บรรจุลดภาระดอกเบี้ยสินค้าคงคลังและคืนพื้นที่ถัง`;
            } else {
                covLvl = 'ok';
                covTxt = `สต็อกรวมรองรับยอดบรรจุได้ ${covDays} วัน (เกณฑ์สมดุล 15–120 วัน) สอดคล้องกับแผนกระจายสินค้า`;
            }
        }
        policyItems.push({ category: 'policy', level: covLvl, text: `3) ระยะเวลาครอบคลุมการบรรจุ (Inventory Coverage): ${covTxt}` });

        // --- Category 2: การผลิต ยอดบรรจุ & อันดับ Top-N ---
        const productionItems = [];
        const rk = rankCtx || {};
        const totalFac = Number(rk.totalFactories) || 1;
        productionItems.push({
            category: 'production',
            level: (rk.prodRank30d === 1 || rk.packRank30d === 1) ? 'ok' : 'info',
            text: `4) อันดับ Top-N เครือข่าย: ยอดผลิตอันดับ #${rk.prodRank30d || '-'}/${totalFac} (${prod30.toLocaleString()} L ใน 30 วัน, สัดส่วน ${Number(rk.prodSharePct || 0).toFixed(1)}% • สะสม ${prodTot.toLocaleString()} L) | ยอดบรรจุอันดับ #${rk.packRank30d || '-'}/${totalFac} (${pack30.toLocaleString()} L ใน 30 วัน, สัดส่วน ${Number(rk.packSharePct || 0).toFixed(1)}% • สะสม ${packTot.toLocaleString()} L)`
        });

        const net30d = (analytics.in30d || 0) - (analytics.out30d || 0);
        const velOk = analytics.utilizationPct >= 95 ? net30d >= -Math.round((analytics.totalCap || 0) * 0.03) : net30d > 0;
        if (!velOk && analytics.utilizationPct < 95 && riskLevel === 'normal') riskLevel = 'watch';
        productionItems.push({
            category: 'production',
            level: velOk ? 'ok' : 'warn',
            text: `5) ดุลการหมุนเวียน 30 วัน: รับเข้า ${analytics.in30d.toLocaleString()} L vs จ่ายออก ${analytics.out30d.toLocaleString()} L (สุทธิ ${net30d >= 0 ? '+' : ''}${net30d.toLocaleString()} L) — ${net30d < 0 && analytics.utilizationPct < 95 ? 'อัตราเบิกสูงกว่ารับ ทำให้สต็อกหลุดเกณฑ์ 95% ควรเพิ่มรอบรับกลั่น' : 'ความเร็วเติม-จ่ายสอดคล้องกับแผนคงสต็อก ≥95%'}`
        });

        const turnoverPct = analytics.totalVol > 0 ? ((pack30 / analytics.totalVol) * 100) : 0;
        let convLvl = 'info';
        let convNote = '';
        if (blend30 === 0 && pack30 === 0) {
            convNote = 'ยังไม่มีรอบรับปรุงและบรรจุในรอบ 30 วันล่าสุด';
        } else if (blend30 > pack30 * 1.25 && blend30 > 0) {
            convLvl = 'warn';
            convNote = `รับปรุง 30 วัน (${blend30.toLocaleString()} L) สูงกว่ายอดบรรจุ (${pack30.toLocaleString()} L) — มีน้ำสุราปรุงรอคิวบรรจุค้างถัง ควรเร่งเปิดไลน์บรรจุ`;
        } else if (pack30 > blend30 * 1.25 && pack30 > 0) {
            convLvl = 'warn';
            convNote = `ยอดบรรจุ (${pack30.toLocaleString()} L) เร่งสูงกว่ายอดปรุงใหม่ (${blend30.toLocaleString()} L) — ควรเตรียมแผนผสมปรุงรอบถัดไปไม่ให้ขาดไลน์บรรจุ`;
        } else {
            convLvl = 'ok';
            convNote = `สมดุลสายปรุง (${blend30.toLocaleString()} L) ต่อสายบรรจุ (${pack30.toLocaleString()} L) และอัตราหมุนสต็อก ${turnoverPct.toFixed(1)}%/เดือน อยู่ในเกณฑ์คล่องตัว`;
        }
        productionItems.push({
            category: 'production',
            level: convLvl,
            text: `6) อัตราแปลงปรุงสู่สายบรรจุ & รอบหมุน (Turnover ${turnoverPct.toFixed(1)}%): ${convNote}`
        });

        // --- Category 3: คุณภาพ QC & อายุบ่ม FIFO ---
        const qualityItems = [];
        if (analytics.qcIssues > 0) {
            riskLevel = 'critical';
            qualityItems.push({ category: 'quality', level: 'critical', text: `7) คุณภาพ QC & อายุบ่ม 14 วัน: พบไม่ผ่านเกณฑ์ QC ${analytics.qcIssues} รายการ (ผ่าน ${analytics.qcPassRate}%) — ต้องปรับปรุงคุณภาพก่อนบรรจุ ขณะที่ 70° บ่มครบ 14 วันอยู่ที่ ${analytics.ready70.toLocaleString()} L` });
        } else {
            const readyRatio = v70 > 0 ? (analytics.ready70 / v70) * 100 : 0;
            if (v70 > 0 && readyRatio < 25 && riskLevel === 'normal') riskLevel = 'watch';
            qualityItems.push({
                category: 'quality',
                level: (v70 > 0 && readyRatio >= 25) ? 'ok' : 'warn',
                text: `7) คุณภาพ QC & อายุบ่ม 14 วัน: ผล QC ผ่าน ${analytics.qcPassRate}% (${analytics.qcTotal} ครั้ง) • สุรา 70° บ่มครบพร้อมปรุง ${readyRatio.toFixed(1)}% (${analytics.ready70.toLocaleString()} L)`
            });
        }

        if (pendingQc24h >= 3) riskLevel = 'critical';
        else if (pendingQc24h > 0 && riskLevel === 'normal') riskLevel = 'watch';
        qualityItems.push({
            category: 'quality',
            level: pendingQc24h >= 3 ? 'critical' : (pendingQc24h > 0 ? 'warn' : 'ok'),
            text: pendingQc24h > 0
                ? `8) วินัยการลงผลตรวจ Lab (Pending QC ≥95% >24 ชม.): พบถังเติมเต็ม ≥95% ค้างลงผล Lab เกิน 24 ชม. จำนวน ${pendingQc24h} ถัง — เร่งกำชับห้อง Lab บันทึกผลก่อนอนุมัติปล่อยจ่าย`
                : '8) วินัยการลงผลตรวจ Lab (Pending QC ≥95% >24 ชม.): ครบถ้วน 0 ถังค้างลงผลเกิน 24 ชม. ลดความเสี่ยงปล่อยสุราก่อนผ่าน Lab'
        });

        // --- Category 4: โครงสร้างถัง สัดส่วนดีกรี & ความเสี่ยง ---
        const fleetItems = [];
        const availTanks = Math.max(0, (analytics.totalTanks || 0) - (analytics.bondedCount || 0) - (analytics.repairCount || 0));
        const emptyTanks = Math.max(0, availTanks - (analytics.activeTankCount || 0));
        fleetItems.push({
            category: 'fleet',
            level: (analytics.repairCount > 2 || analytics.bondedCount > 2) ? 'warn' : 'info',
            text: `9) ประสิทธิภาพการใช้ถัง (Tank Fleet): ใช้งานอยู่ ${analytics.activeTankCount}/${availTanks} ถังพร้อมใช้ (ถังว่าง ${emptyTanks} ถัง • ทัณฑ์บน ${analytics.bondedCount} • ซ่อม ${analytics.repairCount}) — ${emptyTanks > 0 && analytics.utilizationPct < 95 ? `มีถังว่าง ${emptyTanks} ถังรองรับการเติมสต็อกให้ถึงเป้า 95%` : 'กระจายสต็อกเต็มกำลังถังที่มีประสิทธิภาพ'}`
        });

        const runRateText = analytics.daysLeft70 !== null
            ? (analytics.daysLeft70 < 14
                ? (riskLevel = 'critical', `สำรอง 70° อยู่ได้อีกเพียง ${analytics.daysLeft70} วัน (ต่ำกว่า Safety Stock 14 วัน) ต้องประสานส่งน้ำสุราด่วน`)
                : `สำรอง 70° รองรับแผนปรุงได้ ${analytics.daysLeft70} วัน (สูงกว่า Safety Stock 14 วัน)`)
            : 'ยังไม่ได้ตั้งค่าแผนใช้วัตถุดิบต่อเดือน แนะนำตั้งค่า Planning Data เพื่อคำนวณวันสำรองอัตโนมัติ';
        fleetItems.push({
            category: 'fleet',
            level: (analytics.daysLeft70 !== null && analytics.daysLeft70 < 14) ? 'critical' : 'info',
            text: `10) ความมั่นคงวัตถุดิบปรุง (70° Buffer): ${runRateText} และติดตามรอบ FIFO เก่าก่อนใหม่ลดความเสี่ยงอายุบ่มขาดช่วง`
        });

        const totV = Number(analytics.totalVol) || 0;
        const pct70Mix = totV > 0 ? (v70 / totV) * 100 : 0;
        const pct40Mix = totV > 0 ? ((Number(analytics.v40) || 0) / totV) * 100 : 0;
        const pctLowMix = totV > 0 ? ((Number(analytics.vLowOther) || 0) / totV) * 100 : 0;
        const updatedMs = Date.parse(analytics.updatedAt || '');
        const staleDays = updatedMs > 0 ? Math.floor((Date.now() - updatedMs) / 86400000) : null;
        const staleWarn = staleDays !== null && staleDays >= 3;
        if (staleWarn && riskLevel === 'normal') riskLevel = 'watch';
        fleetItems.push({
            category: 'fleet',
            level: staleWarn ? 'warn' : 'info',
            text: `11) โครงสร้างพอร์ตดีกรี & ความสดใหม่ข้อมูล: สัดส่วน 70° (${pct70Mix.toFixed(1)}%) • 40° (${pct40Mix.toFixed(1)}%) • ดีกรีต่ำ 35°/30°/28° (${pctLowMix.toFixed(1)}%) | ${staleWarn ? `ข้อมูลไม่อัปเดตมาแล้ว ${staleDays} วัน ควรติดตามฝ่ายคลังลงบัญชีประจำวัน` : `ข้อมูลล่าสุดอัปเดตปกติ (${staleDays !== null ? (staleDays === 0 ? 'วันนี้' : `${staleDays} วันที่แล้ว`) : 'ล่าสุด'})`}`
        });

        const fpRate = Number(analytics.filterPaperRateAvg || analytics.filterPaperRateLatest || 0);
        const fpStock = Number(analytics.filterPaperStockTotal || 0);
        const fpLow = Number(analytics.filterPaperLowStockCount || 0);
        const fpDue = Number(analytics.filterPaperPreventiveDueCount || 0);
        const fpCostL = Number(analytics.filterPaperCostPerLiter || 0);
        let fpLvl = 'info';
        if (fpDue > 0 || fpLow > 0) {
            fpLvl = fpLow > 0 ? 'critical' : 'warn';
            if (fpLow > 0 && riskLevel !== 'critical') riskLevel = 'watch';
        } else if (fpRate > 0) {
            fpLvl = 'ok';
        }
        const fpAlerts = [];
        if (fpLow > 0) fpAlerts.push(`สต็อกถึงเกณฑ์แจ้งเตือน ${fpLow} รุ่น`);
        if (fpDue > 0) fpAlerts.push(`ถึงรอบเปลี่ยนกระดาษกรอง ${fpDue} เครื่อง`);
        fleetItems.push({
            category: 'fleet',
            level: fpLvl,
            text: fpRate > 0
                ? `12) ประสิทธิภาพกระดาษกรองหลังปรุง: อัตราการใช้เฉลี่ย ${fpRate.toLocaleString(undefined, { maximumFractionDigits: 2 })} L/แผ่น (ล่าสุด ${(Number(analytics.filterPaperRateLatest) || fpRate).toLocaleString(undefined, { maximumFractionDigits: 2 })} L/แผ่น • ต้นทุน ${fpCostL.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 })} บ./L) • คงคลังรวม ${fpStock.toLocaleString()} แผ่น${fpAlerts.length ? ' ⚠️ ' + fpAlerts.join(' และ ') : ' (ปกติ)'}`
                : `12) ประสิทธิภาพกระดาษกรองหลังปรุง: คงคลัง ${fpStock.toLocaleString()} แผ่น • ${fpAlerts.length ? '⚠️ ' + fpAlerts.join(' และ ') : 'ยังไม่มีประวัติรอบเปลี่ยน (เปิดเมนู "กระดาษกรอง" เพื่อบันทึกสต็อกและรอบเปลี่ยน)'}`
        });

        categories.push(
            { id: 'policy', label: 'นโยบายสต็อก & พื้นที่คลัง', icon: 'fa-warehouse', badgeCls: 'bg-blue-50 text-blue-700 border-blue-200', items: policyItems },
            { id: 'production', label: 'การผลิต ยอดบรรจุ & อันดับ Top-N', icon: 'fa-industry', badgeCls: 'bg-emerald-50 text-emerald-700 border-emerald-200', items: productionItems },
            { id: 'quality', label: 'คุณภาพ QC & อายุบ่ม FIFO', icon: 'fa-flask', badgeCls: 'bg-indigo-50 text-indigo-700 border-indigo-200', items: qualityItems },
            { id: 'fleet', label: 'โครงสร้างถัง สัดส่วนดีกรี & ความเสี่ยง', icon: 'fa-shield-alt', badgeCls: 'bg-amber-50 text-amber-800 border-amber-200', items: fleetItems }
        );

        const recs = [...policyItems, ...productionItems, ...qualityItems, ...fleetItems];
        const headline = riskLevel === 'critical'
            ? 'ต่ำกว่านโยบาย ≥95% หรือมีประเด็น QC/Buffer — ต้องเร่งเติมสต็อกและแก้ไขเร่งด่วน'
            : (riskLevel === 'watch'
                ? 'อยู่ระหว่างติดตามให้เข้าเกณฑ์นโยบายคงโรง ≥95% คุณภาพ และสมดุลรายโซน'
                : 'ผ่านนโยบายสต็อกคงโรง ≥95% การผลิตสมดุล และคุณภาพ QC อยู่ในเกณฑ์ดีเยี่ยม');

        return { riskLevel, headline, recommendations: recs, categories };
    }

    async function ensureCloudUserDocExists(factoryId) {
        if (!fbDb || !fbAuth || !fbAuth.currentUser || !factoryId) return false;
        try {
            const uRef = fbDb.collection('users').doc(factoryId);
            let uSnap;
            try { uSnap = await uRef.get({ source: 'server' }); }
            catch (sErr) { uSnap = await uRef.get(); }
            if (uSnap.exists) return true;
            const session = getSession();
            if (!session || (session.username !== factoryId && session.role !== 'admin')) return false;
            const reg = getLocalUsersRegistry();
            const meta = reg[factoryId] || {};
            const nowIso = new Date().toISOString();
            const fallbackSalt = meta.salt || generateSalt(factoryId);
            const fallbackHash = meta.passwordHash || hashPasswordWithSalt(factoryId, fallbackSalt);
            const preservedRole = ['admin', 'manager', 'factory'].includes(meta.role) ? meta.role : 'factory';
            const liveSelfEmail = (session.username === factoryId && fbAuth?.currentUser?.email)
                ? fbAuth.currentUser.email
                : '';
            const safeAuthEmail = liveSelfEmail
                || (meta.authEmail && String(meta.authEmail).endsWith(`@${AUTH_EMAIL_DOMAIN}`) ? meta.authEmail : buildAuthEmail(factoryId, Number(meta.authVersion) || 1));
            await uRef.set({
                username: factoryId,
                displayName: (String(meta.displayName || factoryId).trim().slice(0, 100) || factoryId),
                role: preservedRole,
                salt: fallbackSalt,
                passwordHash: fallbackHash,
                authVersion: Number(meta.authVersion) || 1,
                authEmail: safeAuthEmail,
                authUid: session.username === factoryId ? (fbAuth.currentUser.uid || '') : (meta.authUid || ''),
                active: meta.active !== false,
                createdAt: meta.createdAt || nowIso,
                updatedAt: nowIso,
                createdBy: meta.createdBy || session.username || 'system'
            });
            return true;
        } catch (e) {
            return false;
        }
    }

    function getStagingSeedFactoryPayload(factoryId) {
        if (!IS_STAGING || !factoryId) return null;
        const raw = typeof window !== 'undefined' ? window.__STOCKMS_STAGING_SEED__?.factories?.[factoryId] : null;
        if (!raw || typeof raw !== 'object') return null;
        const cloned = clonePayloadSnapshot(raw);
        if (!cloned) return null;
        const txs = Array.isArray(cloned.liquor_transactions) ? cloned.liquor_transactions : [];
        return {
            username: factoryId,
            factoryName: cloned.factoryName || getLocalUsersRegistry()[factoryId]?.displayName || factoryId,
            initialized: Boolean(cloned.initialized || txs.length > 0),
            updatedAt: cloned.updatedAt || new Date().toISOString(),
            liquor_transactions: txs,
            tank_config: cloned.tank_config || {},
            active_tanks: cloned.active_tanks || { high: null, deg40: null, nextHigh: null, next40: null },
            planning_data: (cloned.planning_data && typeof cloned.planning_data === 'object') ? cloned.planning_data : { highSupply: 0, highUsage: 0, deg40Usage: 0, deg35Usage: 0, deg30Usage: 0, deg28Usage: 0 },
            custom_tanks: ensureReferencedTanksInList(
                (Array.isArray(cloned.custom_tanks) && cloned.custom_tanks.length) ? cloned.custom_tanks : JSON.parse(JSON.stringify(UNIFIED_DEFAULT_TANKS)),
                txs
            ),
            custom_buildings: (cloned.custom_buildings && Object.keys(cloned.custom_buildings).length) ? cloned.custom_buildings : JSON.parse(JSON.stringify(UNIFIED_DEFAULT_BUILDINGS)),
            custom_degree_groups: normalizeDegreeGroups(cloned.custom_degree_groups),
            global_settings: cloned.global_settings || { cap40: 1568000, cap35: 1568000, cap30: 1568000, cap28: 1568000, cap70: 0 },
            tank_settings_history: Array.isArray(cloned.tank_settings_history) ? cloned.tank_settings_history : [],
            custom_qc_limits: cloned.custom_qc_limits || {},
            filter_paper_data: normalizeFilterPaperData(cloned.filter_paper_data)
        };
    }

    function broadcastCrossTabSync(factoryId, updatedAt) {
        const ts = updatedAt || new Date().toISOString();
        try {
            globalBcChannel?.postMessage({
                type: 'DATA_UPDATED',
                factoryId,
                updatedAt: ts,
                envMode: STOCKMS_ENV_MODE,
                senderId: STOCKMS_TAB_ID
            });
        } catch (e) { }
        try {
            localStorage.setItem(SYNC_PULSE_KEY, JSON.stringify({
                factoryId,
                updatedAt: ts,
                envMode: STOCKMS_ENV_MODE,
                senderId: STOCKMS_TAB_ID,
                nonce: Math.random().toString(36).slice(2, 8)
            }));
        } catch (e) { }
    }

    async function readOfflineFallbackPayload(factoryId) {
        const idbPayload = await idbGet('tenants', factoryId);
        if (idbPayload && typeof idbPayload === 'object') {
            idbPayload.liquor_transactions = dedupeTransactionsById(idbPayload.liquor_transactions);
            idbPayload.custom_tanks = ensureReferencedTanksInList(idbPayload.custom_tanks, idbPayload.liquor_transactions);
            idbPayload.custom_degree_groups = normalizeDegreeGroups(idbPayload.custom_degree_groups);
            idbPayload.filter_paper_data = normalizeFilterPaperData(idbPayload.filter_paper_data);
            memoryTenantPayloads[factoryId] = clonePayloadSnapshot(idbPayload) || idbPayload;
            return idbPayload;
        }
        const memOrWorking = readTenantLocalPayload(factoryId);
        if (memOrWorking.initialized && Array.isArray(memOrWorking.liquor_transactions) && memOrWorking.liquor_transactions.length > 0) {
            return memOrWorking;
        }
        if (IS_STAGING) {
            const seeded = getStagingSeedFactoryPayload(factoryId);
            if (seeded) {
                writeTenantLocalPayload(factoryId, seeded);
                return seeded;
            }
        }
        return memOrWorking;
    }

    async function fetchLiveFactoryChunksDirect(docRef, docData) {
        const chunksCol = docRef.collection('chunks');
        const fIdHint = docData?.username || docRef.id;
        const getChunkSnap = async (docId) => {
            try { return await chunksCol.doc(docId).get({ source: 'server' }); }
            catch (e) {
                try { return await chunksCol.doc(docId).get(); } catch (e2) { return null; }
            }
        };

        // ADR-001 + ADR-002: Incremental IndexedDB Cache using planningData.chunkManifest (saves >95% reads & egress!)
        const manifest = docData?.planningData?.chunkManifest;
        if (manifest && manifest.schema === 'monthly-v1' && manifest.chunks && typeof manifest.chunks === 'object') {
            const remoteEntries = Object.entries(manifest.chunks);
            const localCache = fIdHint ? await idbGetFactoryChunkMap(fIdHint) : {};
            const ordered = [];
            const missingIds = [];
            let cacheHits = 0;
            let cacheSavedBytes = 0;

            remoteEntries.forEach(([cid, remoteHash]) => {
                const cached = localCache[cid];
                if (cached && cached.hash === remoteHash && Array.isArray(cached.transactions)) {
                    ordered.push({ chunkId: cid, idx: Number(cached.chunkIndex) || 0, txs: cached.transactions });
                    cacheHits++;
                    cacheSavedBytes += Number(String(remoteHash || '').split(':')[0]) || 0;
                } else {
                    missingIds.push({ cid, remoteHash });
                }
            });

            const fetchedForIdb = [];
            let fetchedBytes = 0;
            if (missingIds.length > 0) {
                const snaps = await runInWaves(missingIds, 12, (item) => getChunkSnap(item.cid));
                snaps.forEach((s, i) => {
                    const cid = missingIds[i].cid;
                    const expectedHash = missingIds[i].remoteHash;
                    if (s && s.exists) {
                        const cd = s.data() || {};
                        const cTxs = Array.isArray(cd.transactions) ? cd.transactions : [];
                        const cIdx = Number(cd.chunkIndex) || 0;
                        const h = fastChunkHash(cTxs);
                        const estB = Number(h.split(':')[0]) || 0;
                        fetchedBytes += estB;
                        ordered.push({ chunkId: cid, idx: cIdx, txs: cTxs });
                        fetchedForIdb.push({ chunkId: cid, chunkIndex: cIdx, hash: expectedHash || h, transactions: cTxs });
                    }
                });
            }

            const remoteIdSet = new Set(remoteEntries.map(([cid]) => cid));
            const staleCacheIds = Object.keys(localCache).filter(cid => !remoteIdSet.has(cid));
            if (fIdHint && (fetchedForIdb.length > 0 || staleCacheIds.length > 0)) {
                idbSyncFactoryChunks(fIdHint, fetchedForIdb, staleCacheIds).catch(() => { });
            }
            if (fIdHint) {
                lastWrittenChunkManifestByFactory[fIdHint] = { ...manifest.chunks };
                delete legacySequentialChunksCountByFactory[fIdHint];
                const totalBytes = remoteEntries.reduce((sum, [, h]) => sum + (Number(String(h || '').split(':')[0]) || 0), 0) + 35000;
                trackQuotaOp({
                    reads: missingIds.length,
                    egressBytes: fetchedBytes,
                    cacheHits,
                    cacheSavedReads: cacheHits,
                    cacheSavedBytes,
                    factoryStorage: {
                        factoryId: fIdHint,
                        factoryName: docData?.factoryName || fIdHint,
                        txCount: Number(docData?.summary?.txCount) || ordered.reduce((s, c) => s + c.txs.length, 0),
                        liveChunkCount: remoteEntries.length,
                        chunkSchema: 'monthly-v1',
                        estBytes: totalBytes,
                        estKB: Math.round(totalBytes / 1024)
                    }
                });
            }

            ordered.sort((a, b) => a.idx - b.idx || a.chunkId.localeCompare(b.chunkId));
            return ordered.reduce((acc, c) => acc.concat(c.txs), []);
        }

        // Legacy Sequential Chunks (chunk_0..N) fallback for unmigrated factories
        const hintCount = Number(docData?.summary?.liveChunkCount)
            || Math.ceil((Number(docData?.summary?.txCount) || 0) / 100)
            || 1;
        const expectedCount = Math.max(1, Math.min(2000, hintCount));

        const indices = Array.from({ length: expectedCount }, (_, i) => i);
        const chunkDocs = await runInWaves(indices, 14, (i) => getChunkSnap(`chunk_${i}`));
        const ordered = [];
        let legacyBytes = 0;
        let readOps = indices.length;
        chunkDocs.forEach((s, i) => {
            if (s && s.exists) {
                const cd = s.data() || {};
                const cTxs = Array.isArray(cd.transactions) ? cd.transactions : [];
                legacyBytes += Number(fastChunkHash(cTxs).split(':')[0]) || 0;
                ordered.push({ idx: Number(cd.chunkIndex ?? i), txs: cTxs });
            }
        });

        // Probe forward only if extra live chunks exist beyond hint (stopped at first missing chunk_N)
        for (let i = expectedCount; i < expectedCount + 100; i++) {
            readOps++;
            const extraSnap = await getChunkSnap(`chunk_${i}`);
            if (!extraSnap || !extraSnap.exists) break;
            const cd = extraSnap.data() || {};
            const cTxs = Array.isArray(cd.transactions) ? cd.transactions : [];
            legacyBytes += Number(fastChunkHash(cTxs).split(':')[0]) || 0;
            ordered.push({ idx: Number(cd.chunkIndex ?? i), txs: cTxs });
        }

        ordered.sort((a, b) => a.idx - b.idx);
        if (fIdHint && ordered.length > 0) {
            const hashMap = {};
            ordered.forEach(c => { hashMap[c.idx] = fastChunkHash(c.txs); });
            lastWrittenChunkHashesByFactory[fIdHint] = hashMap;
            const maxCnt = Math.max(ordered.length, Number(docData?.summary?.liveChunkCount) || ordered.length);
            lastWrittenChunkCountByFactory[fIdHint] = maxCnt;
            legacySequentialChunksCountByFactory[fIdHint] = maxCnt;
            delete lastWrittenChunkManifestByFactory[fIdHint];
            trackQuotaOp({
                reads: readOps,
                egressBytes: legacyBytes,
                factoryStorage: {
                    factoryId: fIdHint,
                    factoryName: docData?.factoryName || fIdHint,
                    txCount: ordered.reduce((s, c) => s + c.txs.length, 0),
                    liveChunkCount: ordered.length,
                    chunkSchema: 'legacy',
                    estBytes: legacyBytes + 35000,
                    estKB: Math.round((legacyBytes + 35000) / 1024)
                }
            });
        }
        let txs = ordered.reduce((acc, c) => acc.concat(c.txs), []);

        // Safety fallback: range-query ONLY chunk_* IDs (never touches snap_* rollback chunks)
        // Prefer monthly chunk_YYYY-MM / chunk_legacy over orphaned sequential chunk_0..N so both sets never double-count!
        if (txs.length === 0 && Number(docData?.summary?.txCount) > 0 && typeof firebase !== 'undefined' && firebase.firestore?.FieldPath) {
            try {
                const docId = firebase.firestore.FieldPath.documentId();
                let qSnap;
                try { qSnap = await chunksCol.where(docId, '>=', 'chunk_').where(docId, '<', 'chunk`').get({ source: 'server' }); }
                catch (e) { qSnap = await chunksCol.where(docId, '>=', 'chunk_').where(docId, '<', 'chunk`').get(); }
                const monthlyParts = [];
                const seqParts = [];
                qSnap.forEach(c => {
                    const cid = String(c.id || '');
                    const cd = c.data() || {};
                    const part = { id: cid, idx: Number(cd.chunkIndex) || 0, txs: Array.isArray(cd.transactions) ? cd.transactions : [] };
                    if (/^chunk_(\d{4}-\d{2}|legacy)(_p\d+)?$/.test(cid)) monthlyParts.push(part);
                    else if (/^chunk_\d+$/.test(cid)) seqParts.push(part);
                });
                const chosen = monthlyParts.length > 0 ? monthlyParts : seqParts;
                trackQuotaOp({ reads: Math.max(1, monthlyParts.length + seqParts.length) });
                txs = chosen.sort((a, b) => a.idx - b.idx || a.id.localeCompare(b.id)).reduce((acc, c) => acc.concat(c.txs), []);
            } catch (e) { }
        }
        return txs;
    }

    async function loadFactoryFromCloud(factoryId) {
        if (IS_STAGING) {
            const staged = await readOfflineFallbackPayload(factoryId);
            cloudStatus = 'online';
            cloudStatusNote = 'STAGING SANDBOX (ข้อมูลจริงจำลอง • ไม่กระทบ DB จริง)';
            updateCloudBadgeUI();
            return staged;
        }
        if (!fbDb || !fbAuth || !fbAuth.currentUser) {
            return await readOfflineFallbackPayload(factoryId);
        }
        try {
            cloudStatus = 'syncing';
            updateCloudBadgeUI();
            const docRef = fbDb.collection('factories').doc(factoryId);
            let snap;
            try { snap = await docRef.get({ source: 'server' }); }
            catch (sErr) { snap = await docRef.get(); }
            if (!snap.exists) {
                cloudStatus = 'online';
                updateCloudBadgeUI();
                return await readOfflineFallbackPayload(factoryId);
            }
            const docData = snap.data() || {};
            knownParentDocExistsByFactory[factoryId] = true;
            let parentEstBytes = 35000;
            try { parentEstBytes = JSON.stringify(docData).length; } catch (e) { }
            trackQuotaOp({ reads: 1, egressBytes: parentEstBytes });
            let rawCloudTxs = await fetchLiveFactoryChunksDirect(docRef, docData);
            // Legacy fallback if older doc stored inline transactions array
            if (rawCloudTxs.length === 0 && Array.isArray(docData.transactions)) {
                rawCloudTxs = docData.transactions;
            }
            const txs = dedupeTransactionsById(rawCloudTxs);
            const hadDuplicateCloudTxs = rawCloudTxs.length > txs.length;
            const rawDocTanks = (Array.isArray(docData.customTanks) && docData.customTanks.length)
                ? docData.customTanks
                : JSON.parse(JSON.stringify(UNIFIED_DEFAULT_TANKS));
            const hadGhostBlendingHigh = rawDocTanks.some(t => isGhostInjectedBlendingTank(t));

            const inferredInitialized = Boolean(
                docData.initialized === true
                || txs.length > 0
                || (docData.summary && Number(docData.summary.txCount) > 0)
                || (docData.tankConfig && Object.keys(docData.tankConfig).length > 0)
                || (Array.isArray(docData.tankSettingsHistory) && docData.tankSettingsHistory.length > 0)
            );
            if (inferredInitialized && docData.initialized !== true && !isReadOnlySession()) {
                docRef.update({ initialized: true }).catch(() => { });
            }

            const mergedCustomTanks = ensureReferencedTanksInList(rawDocTanks, txs);

            const rawPlanning = (docData.planningData && typeof docData.planningData === 'object') ? { ...docData.planningData } : { highSupply: 0, highUsage: 0, deg40Usage: 0, deg35Usage: 0, deg30Usage: 0, deg28Usage: 0 };
            const cloudFilterPaper = normalizeFilterPaperData(rawPlanning.filterPaper);
            const cloudDegreeGroups = normalizeDegreeGroups(rawPlanning.degreeGroups);
            delete rawPlanning.filterPaper;
            delete rawPlanning.degreeGroups;
            delete rawPlanning.chunkManifest;

            const cloudPayload = {
                username: factoryId,
                factoryName: docData.factoryName || factoryId,
                initialized: inferredInitialized,
                updatedAt: docData.updatedAt || new Date().toISOString(),
                liquor_transactions: txs,
                tank_config: docData.tankConfig || {},
                active_tanks: docData.activeTanks || { high: null, deg40: null, nextHigh: null, next40: null },
                planning_data: rawPlanning,
                custom_tanks: mergedCustomTanks,
                custom_buildings: docData.customBuildings || JSON.parse(JSON.stringify(UNIFIED_DEFAULT_BUILDINGS)),
                custom_degree_groups: cloudDegreeGroups,
                global_settings: docData.globalSettings || { cap40: 1568000, cap35: 1568000, cap30: 1568000, cap28: 1568000, cap70: 0 },
                tank_settings_history: Array.isArray(docData.tankSettingsHistory) ? docData.tankSettingsHistory : [],
                custom_qc_limits: docData.customQCLimits || {},
                filter_paper_data: cloudFilterPaper
            };

            const localPayload = await readOfflineFallbackPayload(factoryId);
            const cloudTs = Date.parse(cloudPayload.updatedAt || '0') || 0;
            const localTs = Date.parse(localPayload.updatedAt || '0') || 0;
            lastSyncedCloudUpdatedAtByFactory[factoryId] = cloudPayload.updatedAt;

            const scheduleCloudAutoHealIfNeeded = () => {
                if ((hadDuplicateCloudTxs || hadGhostBlendingHigh) && !IS_STAGING && !autoHealedFactories.has(factoryId)) {
                    const activeSess = getSession();
                    const canHeal = Boolean(activeSess && (activeSess.role === 'admin' || activeSess.username === factoryId));
                    if (canHeal) {
                        autoHealedFactories.add(factoryId);
                        console.warn(`[StockMS Auto-Heal] Repairing ${factoryId}: deduped ${rawCloudTxs.length} -> ${txs.length} txs, ghostBlending=${hadGhostBlendingHigh}`);
                        setTimeout(() => {
                            if (saveQueueByFactory[factoryId] || pendingSavePayloadByFactory[factoryId]) return;
                            const healPayload = clonePayloadSnapshot(cloudPayload);
                            if (!healPayload) return;
                            healPayload.updatedAt = new Date().toISOString();
                            // Keep lastWrittenChunkManifestByFactory intact so excess _p2/_p3 duplicate chunks are deleted as stale!
                            saveFactoryToCloudNow(factoryId, healPayload).catch(() => { });
                        }, 1800);
                    }
                }
            };

            // Fresh device (localPayload.initialized === false) & cloud initialized => always use cloud data
            if (cloudPayload.initialized && !localPayload.initialized) {
                cloudStatus = 'online';
                cloudStatusNote = 'ซิงค์ข้อมูลออนไลน์สำเร็จ';
                updateCloudBadgeUI();
                await writeTenantLocalPayload(factoryId, cloudPayload);
                scheduleCloudAutoHealIfNeeded();
                return cloudPayload;
            }
            if (!cloudPayload.initialized && localPayload.initialized) {
                cloudStatus = 'offline';
                cloudStatusNote = 'มีข้อมูลในเครื่องรอซิงค์ขึ้น Cloud DB';
                updateCloudBadgeUI();
                return localPayload;
            }
            if (localPayload._dirtyOffline === true && localTs > cloudTs && localPayload.initialized) {
                cloudStatus = 'offline';
                cloudStatusNote = 'มีข้อมูลที่ยังไม่ได้ซิงค์ขึ้น Cloud DB (กำลังลองซิงค์ซ้ำ)';
                updateCloudBadgeUI();
                setTimeout(() => {
                    if (getActiveFactoryId() === factoryId && memoryTenantPayloads[factoryId]?._dirtyOffline) {
                        saveFactoryToCloudNow(factoryId, memoryTenantPayloads[factoryId]).catch(() => { });
                    }
                }, 2500);
                return localPayload;
            }
            cloudStatus = 'online';
            cloudStatusNote = 'ซิงค์ข้อมูลออนไลน์สำเร็จ';
            updateCloudBadgeUI();
            await writeTenantLocalPayload(factoryId, cloudPayload);
            scheduleCloudAutoHealIfNeeded();
            return cloudPayload;
        } catch (err) {
            console.warn('Cloud factory load fallback:', err);
            cloudStatus = 'offline';
            cloudStatusNote = 'ใช้ข้อมูลแคชภายในเครื่อง (Offline Cache)';
            updateCloudBadgeUI();
            return await readOfflineFallbackPayload(factoryId);
        }
    }

    async function saveFactoryToCloudNowImpl(factoryId, payload, opts = {}) {
        if (isReadOnlySession()) {
            return false;
        }
        if (IS_STAGING) {
            try {
                const cloned = clonePayloadSnapshot(payload) || payload;
                delete cloned._dirtyOffline;
                await writeTenantLocalPayload(factoryId, cloned);
                lastCloudSaveError = null;
                lastSnapshotSyncAt = cloned.updatedAt || new Date().toISOString();
                cloudStatus = 'online';
                cloudStatusNote = `STAGING • ซิงค์ข้ามหน้าล่าสุด (${new Date(lastSnapshotSyncAt).toLocaleTimeString('th-TH')})`;
                updateCloudBadgeUI();
                broadcastCrossTabSync(factoryId, lastSnapshotSyncAt);
                return true;
            } catch (e) {
                console.warn('Staging save warning:', e);
                return false;
            }
        }
        if (!fbDb || !fbAuth || !fbAuth.currentUser) {
            if (payload) payload._dirtyOffline = true;
            await writeTenantLocalPayload(factoryId, payload);
            broadcastCrossTabSync(factoryId, payload?.updatedAt || new Date().toISOString());
            lastCloudSaveError = { code: 'auth/not-signed-in', message: 'ยังไม่ได้เชื่อมต่อระบบยืนยันตัวตนกลาง (โหมดแคชออฟไลน์)', stage: 'auth' };
            cloudStatus = 'offline';
            cloudStatusNote = 'บันทึกในแคชเครื่อง (รอซิงค์ออนไลน์)';
            updateCloudBadgeUI();
            return false;
        }

        let currentStage = 'prepare';
        try {
            lastCloudSaveError = null;
            cloudStatus = 'syncing';
            updateCloudBadgeUI();

            // Optimistic concurrency check: if another user updated this factory while we were editing/deleting,
            // 3-way merge our local delta onto the fresh remote payload so NEITHER user's work is overwritten!
            const remoteTs = Date.parse(latestRemoteCloudUpdatedAtByFactory[factoryId] || '0') || 0;
            const lastSyncedTs = Date.parse(lastSyncedCloudUpdatedAtByFactory[factoryId] || '0') || 0;
            if (remoteTs > lastSyncedTs && opts?.baseBeforeEdit) {
                currentStage = 'concurrent-merge';
                try {
                    const docRefMerge = fbDb.collection('factories').doc(factoryId);
                    const rSnap = await withCloudTimeout(docRefMerge.get({ source: 'server' }), 8000, 'timeout');
                    if (rSnap && rSnap.exists) {
                        const rDoc = rSnap.data() || {};
                        const rTxs = await withCloudTimeout(fetchLiveFactoryChunksDirect(docRefMerge, rDoc), 10000, 'timeout');
                        const rPlan = (rDoc.planningData && typeof rDoc.planningData === 'object') ? { ...rDoc.planningData } : {};
                        const rFp = normalizeFilterPaperData(rPlan.filterPaper);
                        const rDeg = normalizeDegreeGroups(rPlan.degreeGroups);
                        delete rPlan.filterPaper;
                        delete rPlan.degreeGroups;
                        delete rPlan.chunkManifest;
                        const remotePayload = {
                            username: factoryId,
                            factoryName: rDoc.factoryName || factoryId,
                            initialized: true,
                            updatedAt: rDoc.updatedAt || new Date().toISOString(),
                            liquor_transactions: rTxs,
                            tank_config: rDoc.tankConfig || {},
                            active_tanks: rDoc.activeTanks || { high: null, deg40: null, nextHigh: null, next40: null },
                            planning_data: rPlan,
                            custom_tanks: Array.isArray(rDoc.customTanks) ? rDoc.customTanks : UNIFIED_DEFAULT_TANKS,
                            custom_buildings: rDoc.customBuildings || JSON.parse(JSON.stringify(UNIFIED_DEFAULT_BUILDINGS)),
                            custom_degree_groups: rDeg,
                            global_settings: rDoc.globalSettings || { cap40: 1568000, cap35: 1568000, cap30: 1568000, cap28: 1568000, cap70: 0 },
                            tank_settings_history: Array.isArray(rDoc.tankSettingsHistory) ? rDoc.tankSettingsHistory : [],
                            custom_qc_limits: rDoc.customQCLimits || {},
                            filter_paper_data: rFp
                        };
                        payload = mergeConcurrentPayloads(remotePayload, opts.baseBeforeEdit, payload);
                        payload._dirtyOffline = true;
                        await writeTenantLocalPayload(factoryId, payload);
                        applyPayloadToWorkingLocalStorage(payload, factoryId);
                    }
                } catch (mergeErr) {
                    console.warn('Concurrent merge skipped (fallback to local payload):', mergeErr);
                }
            }

            const txs = dedupeTransactionsById(payload.liquor_transactions);
            payload.liquor_transactions = txs;
            if (Array.isArray(payload.custom_tanks)) {
                payload.custom_tanks = ensureReferencedTanksInList(payload.custom_tanks, txs);
            }
            // ADR-002: Monthly chunk partitioning (editing/deleting any historical date writes ONLY 1 chunk!)
            const monthlyChunks = splitTransactionsIntoMonthlyChunks(txs);
            const chunkCount = Math.max(1, monthlyChunks.length);
            const nextManifest = {};
            let totalChunkEstBytes = 0;
            monthlyChunks.forEach(c => {
                nextManifest[c.chunkId] = c.hash;
                totalChunkEstBytes += c.estBytes;
            });
            const summary = computeFactoryAnalytics(payload);
            summary.liveChunkCount = chunkCount;
            summary.chunkSchema = 'monthly-v1';
            summary.estStorageKB = Math.round((totalChunkEstBytes + 35000) / 1024);

            const docRef = fbDb.collection('factories').doc(factoryId);
            const safeFactoryName = String(payload.factoryName || factoryId).trim().slice(0, 120) || factoryId;
            const session = getSession();
            const safeUpdatedBy = String(session ? session.username : factoryId).trim().slice(0, 64) || factoryId;
            const plainObj = (v) => (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
            const planningForCloud = {
                ...compactPlanningForCloud(plainObj(payload.planning_data)),
                filterPaper: normalizeFilterPaperData(payload.filter_paper_data),
                degreeGroups: normalizeDegreeGroups(payload.custom_degree_groups),
                chunkManifest: { schema: 'monthly-v1', chunks: nextManifest }
            };
            const buildFactoryDoc = () => JSON.parse(JSON.stringify({
                username: factoryId,
                factoryName: safeFactoryName,
                initialized: !!payload.initialized,
                updatedAt: payload.updatedAt,
                updatedBy: safeUpdatedBy,
                summary,
                tankConfig: plainObj(payload.tank_config),
                activeTanks: (payload.active_tanks && typeof payload.active_tanks === 'object') ? payload.active_tanks : {},
                planningData: planningForCloud,
                customTanks: Array.isArray(payload.custom_tanks) ? payload.custom_tanks : UNIFIED_DEFAULT_TANKS,
                customBuildings: plainObj(payload.custom_buildings || UNIFIED_DEFAULT_BUILDINGS),
                globalSettings: plainObj(payload.global_settings),
                tankSettingsHistory: Array.isArray(payload.tank_settings_history) ? payload.tank_settings_history : [],
                customQCLimits: plainObj(payload.custom_qc_limits)
            }));
            let factoryWriteData = buildFactoryDoc();
            if (JSON.stringify(factoryWriteData).length > 820000 && planningForCloud.frontendMeta?.days) {
                const dayKeys = Object.keys(planningForCloud.frontendMeta.days).sort();
                while (dayKeys.length > 30 && JSON.stringify(factoryWriteData).length > 820000) {
                    const dropCount = Math.max(1, Math.floor(dayKeys.length * 0.25));
                    dayKeys.splice(0, dropCount).forEach(k => { delete planningForCloud.frontendMeta.days[k]; });
                    factoryWriteData = buildFactoryDoc();
                }
            }

            // Ensure parent doc exists for chunk rules on brand-new factories ONLY when not already known
            currentStage = 'factory-bootstrap';
            let parentExists = Boolean(knownParentDocExistsByFactory[factoryId]);
            if (!parentExists) {
                try {
                    const preSnap = await docRef.get();
                    trackQuotaOp({ reads: 1 });
                    parentExists = preSnap.exists;
                    if (parentExists) knownParentDocExistsByFactory[factoryId] = true;
                } catch (e) { parentExists = false; }
            }
            if (!parentExists) {
                const initStub = {
                    username: factoryId,
                    factoryName: safeFactoryName,
                    initialized: false,
                    updatedAt: payload.updatedAt,
                    updatedBy: safeUpdatedBy
                };
                try {
                    await docRef.set(initStub, { merge: true });
                    trackQuotaOp({ writes: 1 });
                    parentExists = true;
                    knownParentDocExistsByFactory[factoryId] = true;
                } catch (bootErr) {
                    if (bootErr && bootErr.code === 'permission-denied') {
                        await ensureCloudUserDocExists(factoryId);
                        await docRef.set(initStub, { merge: true });
                        trackQuotaOp({ writes: 1 });
                        parentExists = true;
                        knownParentDocExistsByFactory[factoryId] = true;
                    } else {
                        throw bootErr;
                    }
                }
            }

            // Differential monthly chunk sync with atomic WriteBatch (1 round-trip for daily edits/deletes!)
            currentStage = 'chunks';
            const chunksCol = docRef.collection('chunks');
            const prevManifest = lastWrittenChunkManifestByFactory[factoryId] || {};
            const dirtyChunkEntries = [];
            let dirtyEstBytes = 0;
            monthlyChunks.forEach((c) => {
                if (!prevManifest[c.chunkId] || prevManifest[c.chunkId] !== c.hash || !parentExists) {
                    dirtyEstBytes += c.estBytes;
                    dirtyChunkEntries.push(c);
                }
            });

            // Stale chunk IDs to delete: removed monthly chunks + any legacy chunk_0..N during one-time migration
            const staleChunkIdSet = new Set();
            Object.keys(prevManifest).forEach(oldId => {
                if (!(oldId in nextManifest)) staleChunkIdSet.add(oldId);
            });
            const legacyCnt = Number(legacySequentialChunksCountByFactory[factoryId]) || 0;
            if (legacyCnt > 0) {
                for (let i = 0; i < legacyCnt; i++) staleChunkIdSet.add(`chunk_${i}`);
            }
            const staleChunkIds = Array.from(staleChunkIdSet);

            lastLocalCloudWriteAtByFactory[factoryId] = payload.updatedAt;
            if (!recentLocalWriteTimestampsByFactory[factoryId]) recentLocalWriteTimestampsByFactory[factoryId] = new Set();
            recentLocalWriteTimestampsByFactory[factoryId].add(payload.updatedAt);
            if (recentLocalWriteTimestampsByFactory[factoryId].size > 12) {
                const firstTs = recentLocalWriteTimestampsByFactory[factoryId].values().next().value;
                recentLocalWriteTimestampsByFactory[factoryId].delete(firstTs);
            }

            const commitBatchSafe = async (buildFn, stageLabel) => {
                currentStage = stageLabel;
                const exec = async () => {
                    const batch = fbDb.batch();
                    buildFn(batch);
                    // Hard 12s timeout prevents Firebase SDK exponential backoff from hanging status forever on quota/network failure!
                    await withCloudTimeout(batch.commit(), 12000, 'timeout');
                };
                try {
                    await exec();
                } catch (bErr) {
                    if (bErr && bErr.code === 'permission-denied') {
                        await ensureCloudUserDocExists(factoryId);
                        await exec();
                    } else if (bErr && (bErr.code === 'resource-exhausted' || bErr.code === 'timeout')) {
                        throw bErr;
                    } else {
                        await new Promise(r => setTimeout(r, 250));
                        await exec();
                    }
                }
            };

            const canSingleAtomicCommit = typeof fbDb.batch === 'function'
                && (dirtyChunkEntries.length + staleChunkIds.length) <= 10
                && dirtyEstBytes < 1400000;

            if (canSingleAtomicCommit) {
                // Fast path: 1 single atomic network round-trip for dirty monthly chunks + stale deletes + parent doc!
                await commitBatchSafe((batch) => {
                    dirtyChunkEntries.forEach((c) => {
                        batch.set(chunksCol.doc(c.chunkId), {
                            chunkIndex: c.chunkIndex,
                            transactions: c.transactions,
                            updatedAt: payload.updatedAt
                        });
                    });
                    staleChunkIds.forEach((cid) => batch.delete(chunksCol.doc(cid)));
                    batch.set(docRef, factoryWriteData);
                }, 'atomic-batch');
            } else {
                // Multi-batch parallel waves (up to 40 chunks per wave!) followed by atomic parent + deletes
                if (dirtyChunkEntries.length > 0) {
                    if (typeof fbDb.batch === 'function') {
                        const batchGroups = [];
                        for (let i = 0; i < dirtyChunkEntries.length; i += 10) {
                            batchGroups.push(dirtyChunkEntries.slice(i, i + 10));
                        }
                        await runInWaves(batchGroups, 4, async (grp, gIdx) => {
                            await commitBatchSafe((batch) => {
                                grp.forEach((c) => {
                                    batch.set(chunksCol.doc(c.chunkId), {
                                        chunkIndex: c.chunkIndex,
                                        transactions: c.transactions,
                                        updatedAt: payload.updatedAt
                                    });
                                });
                            }, `chunks-batch-${gIdx}`);
                        });
                    } else {
                        await runInWaves(dirtyChunkEntries, 10, async (c) => {
                            await withCloudTimeout(chunksCol.doc(c.chunkId).set({
                                chunkIndex: c.chunkIndex,
                                transactions: c.transactions,
                                updatedAt: payload.updatedAt
                            }), 12000, 'timeout');
                        });
                    }
                }

                currentStage = 'factory-doc';
                try {
                    await withCloudTimeout(docRef.set(factoryWriteData), 12000, 'timeout');
                } catch (writeErr) {
                    if (writeErr && writeErr.code === 'permission-denied') {
                        await ensureCloudUserDocExists(factoryId);
                        await withCloudTimeout(docRef.set(factoryWriteData), 12000, 'timeout');
                    } else {
                        throw writeErr;
                    }
                }

                // Delete stale monthly chunks & migrated legacy chunk_0..N AFTER parent manifest points to monthly chunks
                if (staleChunkIds.length > 0 && typeof fbDb.batch === 'function') {
                    const delGroups = [];
                    for (let i = 0; i < staleChunkIds.length; i += 40) {
                        delGroups.push(staleChunkIds.slice(i, i + 40));
                    }
                    await runInWaves(delGroups, 3, async (grp, dIdx) => {
                        try {
                            await commitBatchSafe((batch) => {
                                grp.forEach((cid) => batch.delete(chunksCol.doc(cid)));
                            }, `stale-delete-${dIdx}`);
                        } catch (e) { }
                    });
                } else if (staleChunkIds.length > 0) {
                    await runInWaves(staleChunkIds, 10, async (cid) => {
                        try { await chunksCol.doc(cid).delete(); } catch (e) { }
                    });
                }
            }
            knownParentDocExistsByFactory[factoryId] = true;
            lastWrittenChunkManifestByFactory[factoryId] = nextManifest;
            delete legacySequentialChunksCountByFactory[factoryId];
            lastWrittenChunkCountByFactory[factoryId] = chunkCount;
            lastSyncedCloudUpdatedAtByFactory[factoryId] = payload.updatedAt;
            // Sync local IndexedDB chunk cache so next warm load has 100% cache hit (0 reads, 0 egress)!
            idbSyncFactoryChunks(factoryId, dirtyChunkEntries, staleChunkIds).catch(() => { });
            trackQuotaOp({
                writes: dirtyChunkEntries.length + 1,
                deletes: staleChunkIds.length,
                factoryStorage: {
                    factoryId,
                    factoryName: safeFactoryName,
                    txCount: txs.length,
                    liveChunkCount: chunkCount,
                    chunkSchema: 'monthly-v1',
                    estBytes: totalChunkEstBytes + 35000,
                    estKB: summary.estStorageKB
                }
            });

            if (payload._dirtyOffline) {
                delete payload._dirtyOffline;
            }
            await writeTenantLocalPayload(factoryId, payload);
            lastCloudSaveError = null;
            lastSnapshotSyncAt = new Date().toISOString();
            cloudStatus = 'online';
            cloudStatusNote = `ซิงค์ DB & Snapshot ล่าสุด (${new Date(lastSnapshotSyncAt).toLocaleTimeString('th-TH')})`;
            updateCloudBadgeUI();
            broadcastCrossTabSync(factoryId, lastSnapshotSyncAt);
            return true;
        } catch (err) {
            if (payload) payload._dirtyOffline = true;
            await writeTenantLocalPayload(factoryId, payload);
            broadcastCrossTabSync(factoryId, payload?.updatedAt || new Date().toISOString());
            const errCode = err?.code || 'unknown';
            const isQuotaOrTimeout = errCode === 'resource-exhausted' || errCode === 'timeout' || /quota|resource-exhausted/i.test(String(err?.message || ''));
            lastCloudSaveError = {
                code: errCode,
                message: sanitizeCloudErrorMessage(err),
                stage: currentStage,
                isQuotaOrTimeout
            };
            console.warn('Cloud save warning:', currentStage, err);
            cloudStatus = 'offline';
            cloudStatusNote = errCode === 'resource-exhausted'
                ? 'โควต้าเขียนรายวันฐานข้อมูลเต็มชั่วคราว (บันทึกในเครื่องแล้ว • รอซิงค์ใหม่)'
                : (errCode === 'timeout'
                    ? 'ซิงค์ Cloud DB หมดเวลา/โควต้าเต็ม (บันทึกในเครื่องแล้ว • กดลองซิงค์ใหม่)'
                    : `บันทึกในแคชเครื่อง (รอซิงค์ใหม่: ${errCode})`);
            updateCloudBadgeUI();
            return false;
        }
    }

    function saveFactoryToCloudNow(factoryId, explicitPayload, opts = {}) {
        if (isReadOnlySession()) return Promise.resolve(false);
        if (!factoryId) return Promise.resolve(false);
        if (cloudSyncTimer) {
            clearTimeout(cloudSyncTimer);
            cloudSyncTimer = null;
        }
        const payload = clonePayloadSnapshot(explicitPayload || readWorkingPayload(factoryId)) || (explicitPayload || readWorkingPayload(factoryId));
        payload.initialized = true;
        payload.updatedAt = new Date().toISOString();
        // Mark _dirtyOffline BEFORE cloud write so closing/reopening browser mid-hang NEVER loses local deletes/edits!
        if (!IS_STAGING) payload._dirtyOffline = true;
        writeTenantLocalPayload(factoryId, payload);

        const nextGen = (saveGenerationByFactory[factoryId] || 0) + 1;
        saveGenerationByFactory[factoryId] = nextGen;
        const prevPendingBase = pendingSavePayloadByFactory[factoryId]?.baseBeforeEdit || null;
        pendingSavePayloadByFactory[factoryId] = {
            gen: nextGen,
            payload,
            baseBeforeEdit: prevPendingBase || opts?.baseBeforeEdit || null
        };

        if (saveQueueByFactory[factoryId]) {
            // Coalesce into running drain loop — prevents stacking 5+ full cloud writes back-to-back
            return saveQueueByFactory[factoryId];
        }

        const drain = (async () => {
            let lastOk = true;
            try {
                while (pendingSavePayloadByFactory[factoryId]) {
                    const job = pendingSavePayloadByFactory[factoryId];
                    delete pendingSavePayloadByFactory[factoryId];
                    lastOk = await saveFactoryToCloudNowImpl(factoryId, job.payload, { baseBeforeEdit: job.baseBeforeEdit });
                }
            } finally {
                delete saveQueueByFactory[factoryId];
            }
            return lastOk;
        })();
        saveQueueByFactory[factoryId] = drain;
        return drain;
    }

    function scheduleCloudSync() {
        if (isReadOnlySession()) return;
        const factoryId = tabActiveFactoryId || getActiveFactoryId();
        if (!factoryId) return;
        try {
            const owner = localStorage.getItem(WORKING_OWNER_KEY);
            if (owner && owner !== factoryId) return;
        } catch (e) { }
        const payload = readWorkingPayload(factoryId);
        payload.initialized = true; // Any active save implies initialized factory workspace
        payload.updatedAt = new Date().toISOString();
        writeTenantLocalPayload(factoryId, payload);
        try { localStorage.setItem(WORKING_OWNER_KEY, factoryId); } catch (e) { }

        cloudStatus = 'syncing';
        cloudStatusNote = 'กำลังซิงค์ Snapshot ลงฐานข้อมูล...';
        updateCloudBadgeUI();

        if (cloudSyncTimer) clearTimeout(cloudSyncTimer);
        cloudSyncTimer = setTimeout(() => {
            cloudSyncTimer = null;
            saveFactoryToCloudNow(factoryId, readTenantLocalPayload(factoryId));
            refreshMobileShellData();
        }, 120);
    }

    function subscribeFactoryRealtime(factoryId) {
        if (unsubscribeFactorySnap) {
            try { unsubscribeFactorySnap(); } catch (e) { }
            unsubscribeFactorySnap = null;
        }
        if (!fbDb || !fbAuth || !fbAuth.currentUser) return;

        let initialFired = false;
        unsubscribeFactorySnap = fbDb.collection('factories').doc(factoryId).onSnapshot(async (snap) => {
            if (!initialFired) { initialFired = true; return; }
            if (!snap.exists) return;
            const d = snap.data() || {};
            const localMeta = readTenantLocalPayload(factoryId);
            if (d.updatedAt && (d.updatedAt === lastLocalCloudWriteAtByFactory[factoryId] || recentLocalWriteTimestampsByFactory[factoryId]?.has(d.updatedAt))) return;
            if (d.updatedAt) {
                latestRemoteCloudUpdatedAtByFactory[factoryId] = d.updatedAt;
            }
            if (saveQueueByFactory[factoryId] || pendingSavePayloadByFactory[factoryId]) return;
            if (localMeta._dirtyOffline === true && Date.parse(localMeta.updatedAt || '0') >= Date.parse(d.updatedAt || '0')) return;
            // Only pull if updated externally (e.g. another tab/device) and newer
            if (Date.parse(d.updatedAt || '0') > Date.parse(localMeta.updatedAt || '0')) {
                const fresh = await loadFactoryFromCloud(factoryId);
                applyPayloadToWorkingLocalStorage(fresh, factoryId);
                if (fresh && fresh.initialized) closeModal('firstTimeSetupModal');
                triggerHostPageReload();
                refreshMobileShellData();
            }
        }, () => { });
    }

    function payloadsEqual(a, b) {
        if (!a || !b) return false;
        for (const k of TENANT_KEYS) {
            if (JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null)) return false;
        }
        return true;
    }

    async function recordWorkspaceChangeLog(factoryId, prevPayload, nextPayload, opts = {}) {
        if (!factoryId || !prevPayload || !nextPayload) return null;
        const forceLog = Boolean(opts && opts.forceAudit);
        if (!forceLog && payloadsEqual(prevPayload, nextPayload)) return null;

        const isFromFrontend = opts?.sourceApp === 'Frontend' || isFrontendPage();
        const sourceApp = opts?.sourceApp || (isFromFrontend ? 'Frontend' : 'StockMS');

        const prevTxs = dedupeTransactionsById(prevPayload.liquor_transactions);
        const nextTxs = dedupeTransactionsById(nextPayload.liquor_transactions);
        const prevMap = new Map(prevTxs.map(t => [String(t.id), t]));
        const nextMap = new Map(nextTxs.map(t => [String(t.id), t]));

        const addedTxs = nextTxs.filter(t => !prevMap.has(String(t.id)));
        const removedTxs = prevTxs.filter(t => !nextMap.has(String(t.id)));
        const modifiedTxs = nextTxs.filter(t => {
            const old = prevMap.get(String(t.id));
            return old && JSON.stringify(old) !== JSON.stringify(t);
        });

        const settingDiffs = [];
        if (JSON.stringify(prevPayload.tank_config || {}) !== JSON.stringify(nextPayload.tank_config || {})) settingDiffs.push('สถานะถัง');
        if (JSON.stringify(prevPayload.custom_tanks || []) !== JSON.stringify(nextPayload.custom_tanks || [])) settingDiffs.push('รายการถัง');
        if (JSON.stringify(prevPayload.custom_buildings || {}) !== JSON.stringify(nextPayload.custom_buildings || {})) settingDiffs.push('อาคาร');
        if (JSON.stringify(prevPayload.custom_degree_groups || []) !== JSON.stringify(nextPayload.custom_degree_groups || [])) settingDiffs.push('ประเภท/กลุ่มดีกรี');
        if (JSON.stringify(prevPayload.global_settings || {}) !== JSON.stringify(nextPayload.global_settings || {})) settingDiffs.push('ความจุ/ตั้งค่ากลาง');
        const prevFeMeta = prevPayload.planning_data?.frontendMeta || {};
        const nextFeMeta = nextPayload.planning_data?.frontendMeta || {};
        const prevPlanCore = { ...(prevPayload.planning_data || {}) }; delete prevPlanCore.frontendMeta;
        const nextPlanCore = { ...(nextPayload.planning_data || {}) }; delete nextPlanCore.frontendMeta;
        if (JSON.stringify(prevPlanCore) !== JSON.stringify(nextPlanCore)) settingDiffs.push('แผนผลิต');
        if (JSON.stringify(prevFeMeta) !== JSON.stringify(nextFeMeta)) {
            const prevDaysKeys = Object.keys(prevFeMeta.days || {});
            const nextDaysKeys = Object.keys(nextFeMeta.days || {});
            const addedDays = nextDaysKeys.filter(k => !prevDaysKeys.includes(k));
            const removedDays = prevDaysKeys.filter(k => !nextDaysKeys.includes(k));
            if (removedDays.length) settingDiffs.push(`ลบวัน (${removedDays.slice(0, 3).join(', ')})`);
            else if (addedDays.length) settingDiffs.push(`เพิ่มวัน (${addedDays.slice(0, 3).join(', ')})`);
            else if (JSON.stringify(prevFeMeta.days || {}) !== JSON.stringify(nextFeMeta.days || {})) settingDiffs.push('ข้อมูลรายวัน Frontend');
            if (JSON.stringify(prevFeMeta.holdTanks || {}) !== JSON.stringify(nextFeMeta.holdTanks || {})) settingDiffs.push('สถานะ Hold ถัง');
            if (JSON.stringify(prevFeMeta.molassesSuppliers || []) !== JSON.stringify(nextFeMeta.molassesSuppliers || [])) settingDiffs.push('แหล่งกากน้ำตาล');
            if (JSON.stringify(prevFeMeta.tankLotHistory || {}) !== JSON.stringify(nextFeMeta.tankLotHistory || {})) settingDiffs.push('ประวัติ Lot ถัง');
            if (JSON.stringify(prevFeMeta.pctLiquorConfig || {}) !== JSON.stringify(nextFeMeta.pctLiquorConfig || {})) settingDiffs.push('ตั้งค่า %สุรา/CVD');
            if (JSON.stringify(prevFeMeta.tankConfigs || {}) !== JSON.stringify(nextFeMeta.tankConfigs || {})) settingDiffs.push('สเปคถัง Frontend');
        }
        if (JSON.stringify(prevPayload.active_tanks || {}) !== JSON.stringify(nextPayload.active_tanks || {})) settingDiffs.push('ถังใช้งานหลัก');
        if (JSON.stringify(prevPayload.custom_qc_limits || {}) !== JSON.stringify(nextPayload.custom_qc_limits || {})) settingDiffs.push('เกณฑ์ QC');
        if (JSON.stringify(prevPayload.filter_paper_data || {}) !== JSON.stringify(nextPayload.filter_paper_data || {})) settingDiffs.push('กระดาษกรอง');

        let action = opts?.action || 'DATA_UPDATE';
        let category = opts?.category || 'data';
        let actionLabel = opts?.actionLabel || 'อัปเดตข้อมูลคลัง';
        const parts = [];
        if (opts?.summaryText) parts.push(String(opts.summaryText));

        if (!opts?.action) {
            if (prevTxs.length > 0 && nextTxs.length === 0 && addedTxs.length === 0 && settingDiffs.includes('รายการถัง')) {
                action = 'SYSTEM_RESET';
                category = 'data';
                actionLabel = 'ล้างข้อมูลโรงงาน';
                parts.push(`ล้างรายการเดินบัญชีทั้งหมด ${prevTxs.length} รายการ และตั้งค่าถังกลับค่าเริ่มต้น`);
            } else if (addedTxs.length > 3 && removedTxs.length >= 0 && settingDiffs.length >= 2) {
                action = 'DATA_IMPORT';
                category = 'data';
                actionLabel = 'นำเข้าไฟล์สำรองข้อมูล';
                parts.push(`นำเข้ารายการเคลื่อนไหวรวม ${nextTxs.length} รายการ (จากเดิม ${prevTxs.length} รายการ)`);
            } else if (addedTxs.length > 0 && removedTxs.length === 0 && modifiedTxs.length === 0) {
                const first = addedTxs[0];
                const totalAddVol = addedTxs.reduce((s, x) => s + (parseFloat(x.volume ?? x.vol ?? 0) || 0), 0);
                const tType = String(first.type || '').toUpperCase();
                category = 'tx';
                if (addedTxs.length === 1) {
                    if (tType === 'BLEND_IN' || tType === 'BLEND_OUT') {
                        action = 'TX_BLEND';
                        actionLabel = 'บันทึกปรุงสุรา';
                    } else if (tType.includes('TRANSFER')) {
                        action = 'TX_TRANSFER';
                        actionLabel = 'บันทึกโอนย้ายถัง';
                    } else if (tType.includes('OUT')) {
                        action = 'TX_ISSUE_OUT';
                        actionLabel = 'บันทึกจ่ายออกสุรา';
                    } else {
                        action = 'TX_RECEIVE_IN';
                        actionLabel = 'บันทึกรับเข้าสุรา';
                    }
                    parts.push(`ถัง ${first.tankId || '-'} (${tType || 'TX'}) ปริมาณ ${totalAddVol.toLocaleString(undefined, { maximumFractionDigits: 1 })} L${first.batch ? ' • Batch ' + first.batch : ''}`);
                } else {
                    const hasTransfer = addedTxs.every(t => String(t.type || '').toUpperCase().includes('TRANSFER'));
                    const hasBlend = addedTxs.some(t => String(t.type || '').toUpperCase().includes('BLEND'));
                    action = hasBlend ? 'TX_BLEND' : (hasTransfer ? 'TX_TRANSFER' : 'TX_BATCH_ADD');
                    actionLabel = hasBlend ? 'บันทึกปรุงสุรา' : (hasTransfer ? 'บันทึกโอนย้ายสุรา' : `เพิ่มรายการสุรา ${addedTxs.length} รายการ`);
                    const tanksStr = [...new Set(addedTxs.map(x => x.tankId).filter(Boolean))].slice(0, 4).join(', ');
                    parts.push(`เพิ่ม ${addedTxs.length} รายการ${tanksStr ? ' (ถัง ' + tanksStr + ')' : ''}`);
                }
            } else if (removedTxs.length > 0 && addedTxs.length === 0 && modifiedTxs.length === 0) {
                category = 'tx';
                action = 'TX_DELETE';
                actionLabel = removedTxs.length === 1 ? 'ลบรายการเคลื่อนไหว' : `ลบ ${removedTxs.length} รายการเคลื่อนไหว`;
                const totalDelVol = removedTxs.reduce((s, x) => s + (parseFloat(x.volume ?? x.vol ?? 0) || 0), 0);
                const r0 = removedTxs[0];
                parts.push(`ลบ${removedTxs.length === 1 ? `ถัง ${r0.tankId || '-'} (${r0.type || '-'})` : ` ${removedTxs.length} รายการ`} ปริมาณ ${totalDelVol.toLocaleString(undefined, { maximumFractionDigits: 1 })} L`);
            } else if (modifiedTxs.length > 0 && addedTxs.length === 0 && removedTxs.length === 0) {
                category = 'tx';
                action = 'TX_EDIT';
                actionLabel = 'แก้ไขรายการเคลื่อนไหว';
                parts.push(`แก้ไขข้อมูล ${modifiedTxs.length} รายการ (ถัง ${modifiedTxs[0].tankId || '-'})`);
            } else if (addedTxs.length > 0 || removedTxs.length > 0 || modifiedTxs.length > 0) {
                category = 'tx';
                action = 'TX_BULK_UPDATE';
                actionLabel = isFromFrontend ? 'บันทึก/แก้ไขข้อมูลรายวัน' : 'ปรับปรุง/รับ-จ่ายรายการคลัง';
                parts.push(`เพิ่ม ${addedTxs.length}, ลบ ${removedTxs.length}, แก้ไข ${modifiedTxs.length} รายการ`);
            } else if (settingDiffs.length > 0) {
                category = 'settings';
                action = settingDiffs.includes('เกณฑ์ QC') ? 'QC_LIMITS_UPDATE' : (isFromFrontend ? 'FRONTEND_META_UPDATE' : 'MASTER_SETTINGS_UPDATE');
                actionLabel = isFromFrontend ? 'แก้ไขข้อมูล/ตั้งค่าหน้างาน' : 'แก้ไขตั้งค่าระบบ';
            }
        } else if (addedTxs.length > 0 || removedTxs.length > 0 || modifiedTxs.length > 0) {
            parts.push(`(+${addedTxs.length}/-${removedTxs.length}/~${modifiedTxs.length} รายการ)`);
        }

        if (isFromFrontend && !String(actionLabel).startsWith('[Frontend]')) {
            actionLabel = `[Frontend] ${actionLabel}`;
        }

        if (settingDiffs.length > 0 && !opts?.summaryText) {
            parts.push(`เปลี่ยน: ${settingDiffs.join(', ')}`);
        }

        const affectedTxIds = [
            ...addedTxs.map(t => t.id),
            ...removedTxs.map(t => t.id),
            ...modifiedTxs.map(t => t.id)
        ].filter(id => id !== undefined && id !== null).slice(0, 20);

        return writeAuditLog(action, factoryId, {
            category,
            actionLabel,
            summaryText: parts.join(' • ') || 'บันทึกการเปลี่ยนแปลงข้อมูลคลัง',
            sourceApp,
            beforePayload: prevPayload,
            afterPayload: nextPayload,
            canRollback: true,
            autoSave: Boolean(opts?.autoSave),
            extra: affectedTxIds.length ? { affectedTxIds } : undefined
        });
    }

    async function flushPendingWorkspaceDiff(explicitFactoryId) {
        if (pendingDiffTimer) {
            clearTimeout(pendingDiffTimer);
            pendingDiffTimer = null;
        }
        const fId = explicitFactoryId || getActiveFactoryId();
        if (!fId || !pendingDiffBeforeMap[fId]) return;
        const prevPayload = pendingDiffBeforeMap[fId];
        delete pendingDiffBeforeMap[fId];
        const nextPayload = clonePayloadSnapshot(readTenantLocalPayload(fId));
        await recordWorkspaceChangeLog(fId, prevPayload, nextPayload);
    }

    function subscribeAdminAuditLogsRealtime() {
        if (unsubscribeAuditLogsSnap) {
            try { unsubscribeAuditLogsSnap(); } catch (e) { }
            unsubscribeAuditLogsSnap = null;
        }
        // ADR-004: Disabled automatic onSnapshot(120) on login to save Spark Reads & Egress!
        // Audit Logs now load on-demand (50/page) when Admin opens the Logs modal; same-browser cross-tab updates remain instant via BroadcastChannel.
    }

    async function adminRollbackFactory(logId, mode = 'after', skipConfirm = false) {
        const session = getSession();
        if (!session || session.role !== 'admin') {
            throw new Error('สิทธิ์เฉพาะ Admin เท่านั้น');
        }
        const logs = readLocalAuditLogs();
        const entry = logs.find(x => x.id === logId);
        if (!entry) throw new Error('ไม่พบรายการ Log ที่ต้องการย้อนกลับ');
        const targetFactory = entry.target || '';
        if (!targetFactory || targetFactory === 'admin') {
            throw new Error('รายการนี้ไม่มีข้อมูลคลังโรงงานสำหรับย้อนกลับ');
        }

        // Preserve any currently open factory's working data cleanly before touching targetFactory
        const activeBeforeRollback = getActiveFactoryId();
        if (activeBeforeRollback && activeBeforeRollback !== targetFactory) {
            writeTenantLocalPayload(activeBeforeRollback, readWorkingPayload(activeBeforeRollback));
        }

        const currentBefore = clonePayloadSnapshot(
            activeBeforeRollback === targetFactory
                ? readWorkingPayload(targetFactory)
                : await loadFactoryFromCloud(targetFactory)
        );
        const currStats = computeFactoryAnalytics(currentBefore);
        const lbl = (entry.details && entry.details.actionLabel) || entry.action;

        let targetSnapshot = null;
        let modeLabel = '';

        if (mode === 'single_tx') {
            const idsSet = new Set(((entry.details && entry.details.affectedTxIds) || []).map(x => String(x)));
            if (!idsSet.size) {
                throw new Error('Log รายการนี้ไม่มี ID รายการย่อยสำหรับย้อนเฉพาะรายการ');
            }
            const beforeSnap = await loadSnapshotPayload(entry, 'before');
            const afterSnap = await loadSnapshotPayload(entry, 'after');
            if (!beforeSnap && !afterSnap) {
                throw new Error('ไม่พบ Snapshot สำหรับจุดเวลานี้ในระบบ');
            }
            const merged = clonePayloadSnapshot(currentBefore);
            const currentTxs = Array.isArray(merged.liquor_transactions) ? [...merged.liquor_transactions] : [];
            const beforeMap = new Map((beforeSnap?.liquor_transactions || []).map(t => [String(t.id), t]));
            idsSet.forEach(idStr => {
                const idx = currentTxs.findIndex(t => String(t.id) === idStr);
                if (beforeMap.has(idStr)) {
                    const prevItem = JSON.parse(JSON.stringify(beforeMap.get(idStr)));
                    if (idx >= 0) currentTxs[idx] = prevItem;
                    else currentTxs.push(prevItem);
                } else if (idx >= 0) {
                    currentTxs.splice(idx, 1);
                }
            });
            merged.liquor_transactions = currentTxs;
            targetSnapshot = merged;
            modeLabel = `ย้อนกลับเฉพาะรายการ ID: ${Array.from(idsSet).join(', ')}`;
        } else {
            targetSnapshot = await loadSnapshotPayload(entry, mode);
            if (!targetSnapshot) {
                throw new Error('ไม่พบ Snapshot สำหรับจุดเวลานี้ในระบบ');
            }
            modeLabel = mode === 'before' ? 'ย้อนกลับไปก่อนทำรายการนี้ (Undo)' : 'ย้อนข้อมูลไปยังสถานะ ณ จุดเวลานี้ (Restore)';
        }

        const snapStats = computeFactoryAnalytics(targetSnapshot);

        if (!skipConfirm && typeof Swal !== 'undefined') {
            const esc = escapeHtml;
            const res = await Swal.fire({
                title: 'ยืนยันการย้อนข้อมูลเฉพาะโรงงานนี้?',
                html: `
                    <div class="text-left text-xs space-y-2.5">
                        <div class="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800">
                            <div class="font-extrabold">${esc(modeLabel)}</div>
                            <div class="mt-1">เฉพาะคลังเป้าหมาย: <b>${esc(targetFactory)}</b> (โรงงานอื่นคงไว้ตามปัจจุบัน)</div>
                            <div>อ้างอิง Log: <b>${esc(lbl)}</b> (${esc((entry.timestamp || '').replace('T', ' ').slice(0, 19))})</div>
                        </div>
                        <div class="grid grid-cols-2 gap-2">
                            <div class="p-2.5 rounded-xl bg-slate-100 border border-slate-200">
                                <div class="text-[10px] font-bold text-slate-500">ข้อมูลปัจจุบัน (${esc(targetFactory)})</div>
                                <div class="font-black text-slate-800 mt-0.5">${currStats.txCount} รายการ</div>
                                <div class="text-[11px] text-slate-600">${currStats.totalVol.toLocaleString()} L</div>
                            </div>
                            <div class="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200">
                                <div class="text-[10px] font-bold text-emerald-700">หลังย้อนข้อมูล (${esc(targetFactory)})</div>
                                <div class="font-black text-emerald-800 mt-0.5">${snapStats.txCount} รายการ</div>
                                <div class="text-[11px] text-emerald-700">${snapStats.totalVol.toLocaleString()} L</div>
                            </div>
                        </div>
                        <div class="text-[11px] text-slate-500">* การย้อนข้อมูลจะจำกัดเฉพาะ ${esc(targetFactory)} เท่านั้น ไม่กระทบโรงงานอื่น</div>
                    </div>
                `,
                icon: 'warning',
                showCancelButton: true,
                confirmButtonColor: '#e11d48',
                confirmButtonText: '<i class="fas fa-history mr-1"></i> ยืนยันย้อนข้อมูล',
                cancelButtonText: 'ยกเลิก'
            });
            if (!res.isConfirmed) return false;
        }

        const restored = clonePayloadSnapshot(targetSnapshot);
        restored.username = targetFactory;
        restored.updatedAt = new Date().toISOString();
        restored.initialized = (Array.isArray(restored.liquor_transactions) && restored.liquor_transactions.length > 0) || !!targetSnapshot.initialized;

        writeTenantLocalPayload(targetFactory, restored);
        await saveFactoryToCloudNow(targetFactory, restored);

        if (getActiveFactoryId() === targetFactory) {
            isApplyingRollback = true;
            try {
                applyPayloadToWorkingLocalStorage(restored);
                triggerHostPageReload();
                refreshMobileShellData();
            } finally {
                isApplyingRollback = false;
            }
        }

        try {
            globalBcChannel?.postMessage({ type: 'DATA_UPDATED', factoryId: targetFactory });
        } catch (e) { }

        const modeTxt = mode === 'single_tx' ? 'เฉพาะ ID รายการ' : (mode === 'before' ? 'ก่อนรายการ' : 'ณ จุดเวลา');
        await writeAuditLog('ADMIN_ROLLBACK', targetFactory, {
            category: 'rollback',
            actionLabel: 'Admin ย้อนข้อมูลโรงงาน',
            summaryText: `ย้อนคลัง ${targetFactory} (${modeTxt}: ${lbl}) • รายการ ${currStats.txCount} → ${snapStats.txCount}`,
            beforePayload: currentBefore,
            afterPayload: restored,
            canRollback: true,
            extra: { refLogId: entry.id, rollbackMode: mode }
        });

        renderAdminLogsModal();
        if (!skipConfirm && typeof Swal !== 'undefined') {
            Swal.fire('ย้อนข้อมูลสำเร็จ!', `โรงงาน ${targetFactory} ถูกย้อนข้อมูลกลับไปมี ${snapStats.txCount} รายการ (${snapStats.totalVol.toLocaleString()} L) แล้ว โดยโรงงานอื่นยังเป็นข้อมูลปัจจุบัน`, 'success');
        }
        return true;
    }

    async function clearAuditLogsByPeriod(periodType = 'month', explicitPeriod = null, skipConfirm = false) {
        const session = getSession();
        if (!session || session.role !== 'admin') {
            throw new Error('สิทธิ์เฉพาะ Admin เท่านั้น');
        }
        let prefix = explicitPeriod ? String(explicitPeriod).trim() : '';
        if (!prefix) {
            prefix = periodType === 'year'
                ? (document.getElementById('adminClearLogsYear')?.value || '')
                : (document.getElementById('adminClearLogsMonth')?.value || '');
        }
        if (!prefix) {
            if (typeof Swal !== 'undefined') Swal.fire('กรุณาเลือกช่วงเวลา', 'เลือกเดือนหรือปีที่ต้องการล้างประวัติ Logs ก่อนดำเนินการ', 'warning');
            return 0;
        }
        const fUser = document.getElementById('adminLogFilterUser')?.value || 'ALL';
        const allLogs = readLocalAuditLogs();
        const matches = allLogs.filter(l => {
            const ts = String(l.timestamp || '');
            if (!ts.startsWith(prefix)) return false;
            if (fUser !== 'ALL' && l.actor !== fUser && l.target !== fUser) return false;
            return true;
        });

        if (!matches.length) {
            if (!skipConfirm && typeof Swal !== 'undefined') {
                Swal.fire('ไม่พบ Logs ที่ตรงเงื่อนไข', `ไม่มีประวัติการใช้งานในช่วง ${prefix}${fUser !== 'ALL' ? ` ของ ${fUser}` : ''}`, 'info');
            }
            return 0;
        }

        const periodText = periodType === 'year' ? `ทั้งปี ${prefix}` : `ประจำเดือน ${prefix}`;
        if (!skipConfirm && typeof Swal !== 'undefined') {
            const esc = escapeHtml;
            const res = await Swal.fire({
                title: 'ยืนยันล้าง Logs ในระบบ?',
                html: `<div class="text-xs text-left space-y-1.5 p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800">
                    <div>ต้องการลบ Logs <b>${esc(periodText)}</b>${fUser !== 'ALL' ? ` เฉพาะ <b>${esc(fUser)}</b>` : ' ทุกโรงงาน'}</div>
                    <div>พบทั้งหมด <b>${matches.length}</b> รายการ (รวม Snapshot ที่ผูกกับ Logs ชุดนี้)</div>
                    <div class="text-[11px] text-rose-600 mt-1">* ข้อมูลสต็อกคงคลังจริงของโรงงานจะไม่ได้รับผลกระทบ</div>
                </div>`,
                icon: 'warning',
                showCancelButton: true,
                confirmButtonColor: '#dc2626',
                confirmButtonText: `ลบ ${matches.length} Logs`,
                cancelButtonText: 'ยกเลิก'
            });
            if (!res.isConfirmed) return 0;
        }

        const delIds = new Set(matches.map(m => m.id));
        const keptLogs = allLogs.filter(l => !delIds.has(l.id));
        saveLocalAuditLogs(keptLogs);

        matches.forEach(m => {
            delete memorySnapshotsMap[m.id];
            idbDelete('snapshots', m.id).catch(() => { });
        });
        try { localStorage.removeItem(LOCAL_SNAPSHOTS_KEY); } catch (e) { }

        if (fbDb && fbAuth?.currentUser) {
            const docIdField = (typeof firebase !== 'undefined' && firebase.firestore?.FieldPath) ? firebase.firestore.FieldPath.documentId() : null;
            for (const m of matches) {
                try { await fbDb.collection('auditLogs').doc(m.id).delete(); } catch (e) { }
                if (m.target && m.target !== 'admin') {
                    try {
                        const prefix = `snap_${m.id}_`;
                        const chunksCol = fbDb.collection('factories').doc(m.target).collection('chunks');
                        const ops = [];
                        if (docIdField) {
                            const qSnap = await chunksCol.where(docIdField, '>=', prefix).where(docIdField, '<', prefix + '\uf8ff').get();
                            qSnap.forEach(doc => ops.push(doc.ref.delete()));
                        }
                        if (ops.length) await Promise.all(ops);
                    } catch (e) { }
                }
            }
        }

        await writeAuditLog('ADMIN_CLEAR_LOGS', fUser === 'ALL' ? 'system' : fUser, {
            category: 'data',
            actionLabel: 'ล้างประวัติ Logs ตามช่วงเวลา',
            summaryText: `Admin ล้าง Logs ${periodText} (${matches.length} รายการ${fUser !== 'ALL' ? ' • ' + fUser : ''})`,
            canRollback: false
        });
        renderAdminLogsModal();
        if (!skipConfirm && typeof Swal !== 'undefined') {
            Swal.fire('ล้าง Logs สำเร็จ!', `ลบ Logs ${periodText} จำนวน ${matches.length} รายการเพื่อประหยัดพื้นที่ฐานข้อมูลแล้ว`, 'success');
        }
        return matches.length;
    }

    function triggerHostPageReload() {
        try {
            if (typeof window.reloadAllStorageData === 'function') {
                window.reloadAllStorageData();
            }
            if (typeof window.recalculateState === 'function') {
                window.recalculateState();
            }
            if (typeof window.updateAllData === 'function') {
                window.updateAllData();
            }
            if (typeof window.updateQCAlertBadges === 'function') {
                window.updateQCAlertBadges();
            }
            if (typeof refreshQcPendingReminders === 'function') {
                refreshQcPendingReminders();
            }
            if (typeof refreshFilterPaperBadges === 'function') {
                refreshFilterPaperBadges();
            }
            if (typeof window.onStockMSWorkspaceLoaded === 'function') {
                const fId = getActiveFactoryId();
                if (fId) window.onStockMSWorkspaceLoaded(fId, readWorkingPayload(fId));
            }
        } catch (err) {
            console.warn('Page reload hook error:', err);
        }
    }

    async function handleExternalWorkspaceSync(factoryId) {
        const activeId = getActiveFactoryId();
        if (!activeId || (factoryId && factoryId !== activeId)) return;
        const fresh = await idbGet('tenants', activeId);
        if (fresh && typeof fresh === 'object') {
            fresh.custom_tanks = ensureReferencedTanksInList(fresh.custom_tanks, fresh.liquor_transactions);
            fresh.custom_degree_groups = normalizeDegreeGroups(fresh.custom_degree_groups);
            fresh.filter_paper_data = normalizeFilterPaperData(fresh.filter_paper_data);
            memoryTenantPayloads[activeId] = clonePayloadSnapshot(fresh) || fresh;
            applyPayloadToWorkingLocalStorage(fresh, activeId);
        }
        triggerHostPageReload();
        refreshMobileShellData();
        refreshFilterPaperBadges();
    }

    function applyReadOnlyModeUI() {
        const ro = isReadOnlySession();
        if (typeof document === 'undefined' || !document.body) return;
        document.body.classList.toggle('stockms-readonly-mode', ro);
        if (!document.getElementById('stockmsReadOnlyStyle')) {
            const st = document.createElement('style');
            st.id = 'stockmsReadOnlyStyle';
            st.textContent = `
                body.stockms-readonly-mode .stockms-write-only,
                body.stockms-readonly-mode #transactionForm,
                body.stockms-readonly-mode #cancelEditBtn,
                body.stockms-readonly-mode #navBtnImportJson,
                body.stockms-readonly-mode #fpReplaceForm,
                body.stockms-readonly-mode #fpItemForm,
                body.stockms-readonly-mode #fpTabBtnSettings,
                body.stockms-readonly-mode #fpPaneSettings,
                body.stockms-readonly-mode #btnQcCompAddParam,
                body.stockms-readonly-mode #btnQcBannerConfig,
                body.stockms-readonly-mode #tank-modal #hold-reason-input,
                body.stockms-readonly-mode .kosmate-radial-item[data-radial-action="tx"] {
                    display: none !important;
                }
                body.stockms-readonly-mode button[onclick*="openMasterSettingsModal"],
                body.stockms-readonly-mode button[onclick*="manageTankSettings"],
                body.stockms-readonly-mode button[onclick*="managePlanning"],
                body.stockms-readonly-mode button[onclick*="manageBuildings"],
                body.stockms-readonly-mode button[onclick*="resetSystem"],
                body.stockms-readonly-mode button[onclick*="deleteFilterPaperCycle"],
                body.stockms-readonly-mode button[onclick*="promptAdjustFilterPaperStock"],
                body.stockms-readonly-mode button[onclick*="editFilterPaperItem"],
                body.stockms-readonly-mode button[onclick*="deleteFilterPaperItem"],
                body.stockms-readonly-mode button[onclick*="addFilterPaperRecipeRow"],
                body.stockms-readonly-mode button[onclick*="removeFilterPaperRecipeRow"],
                body.stockms-readonly-mode button[onclick*="removeFilterPaperMachine"],
                body.stockms-readonly-mode button[onclick*="switchFilterPaperTab('replace')"],
                body.stockms-readonly-mode button[onclick*="editDashboardTransactionQC"],
                body.stockms-readonly-mode button[onclick*="saveCurrentDegreeQCLimits"],
                body.stockms-readonly-mode button[onclick*="resetCurrentDegreeQCLimits"],
                body.stockms-readonly-mode button[onclick*="applyPresetFactoryLimits"],
                body.stockms-readonly-mode button[onclick*="addCustomQcParameter"],
                body.stockms-readonly-mode button[onclick*="saveCustomQcReading"],
                body.stockms-readonly-mode button[onclick*="deleteCustomQcReading"],
                body.stockms-readonly-mode span[onclick*="deleteCustomQcParameter"],
                body.stockms-readonly-mode button[onclick*="editTransaction("],
                body.stockms-readonly-mode button[onclick*="deleteTransaction("],
                body.stockms-readonly-mode button[onclick*="openQuickQcEntryModal"],
                body.stockms-readonly-mode button[onclick*="saveDailyFormExplicit"],
                body.stockms-readonly-mode button[onclick*="clearCurrentDayForm"],
                body.stockms-readonly-mode button[onclick*="deleteWorkingDate"],
                body.stockms-readonly-mode button[onclick*="saveInitialSetupAndStart"],
                body.stockms-readonly-mode button[onclick*="resetToNov17FactoryPreset"],
                body.stockms-readonly-mode button[onclick*="openAddMolassesSupplierModal"],
                body.stockms-readonly-mode button[onclick*="openManageMolassesSuppliersModal"],
                body.stockms-readonly-mode button[onclick*="openEditLotHistoryModal"],
                body.stockms-readonly-mode button[onclick*="toggleTankHold"],
                body.stockms-readonly-mode button[onclick*="syncBottlingReceiveFromDispatch"],
                body.stockms-readonly-mode button[onclick*="addDispatchRow"],
                body.stockms-readonly-mode button[onclick*="removeDispatchRow"],
                body.stockms-readonly-mode button[onclick*="addReceive40Tank"],
                body.stockms-readonly-mode button[onclick*="removeReceive40Tank"],
                body.stockms-readonly-mode button[onclick*="addSource70Row"],
                body.stockms-readonly-mode button[onclick*="removeSource70Row"],
                body.stockms-readonly-mode button[onclick*="addBlendingRateOption"],
                body.stockms-readonly-mode button[onclick*="removeBlendingRateOption"],
                body.stockms-readonly-mode button[onclick*="autoFillBlendingSapMatDoc"],
                body.stockms-readonly-mode button[onclick*="autoSplitDistillationOverflow"],
                body.stockms-readonly-mode button[onclick*="resetLastTankGaugeAuto"],
                body.stockms-readonly-mode button[onclick*="addDistillation"],
                body.stockms-readonly-mode button[onclick*="removeDistillation"],
                body.stockms-readonly-mode button[onclick*="addTransfer"],
                body.stockms-readonly-mode button[onclick*="removeTransfer"] {
                    display: none !important;
                }
                body.stockms-readonly-mode button[onclick*="editTransactionQC("] {
                    pointer-events: none !important;
                    cursor: default !important;
                }
                body.stockms-readonly-mode #view-form input,
                body.stockms-readonly-mode #view-form select,
                body.stockms-readonly-mode #view-form textarea,
                body.stockms-readonly-mode #qcSettingsCards input,
                body.stockms-readonly-mode #qcSettingsCards select {
                    pointer-events: none !important;
                    background-color: #f8fafc !important;
                    opacity: 0.88;
                }
            `;
            document.head.appendChild(st);
        }
        // On index.html, collapse the Transaction Entry card cleanly in read-only mode
        if (!isFrontendPage() && !isDashboardPage()) {
            const txForm = document.getElementById('transactionForm');
            const txCard = txForm?.closest?.('.glass-card, section, div.rounded-2xl, div.rounded-3xl');
            if (txCard) txCard.classList.toggle('hidden', ro);
        }
        // On Frontend.html, hide write-focused navigation tabs (setup) and add read-only notice inside form view
        if (isFrontendPage()) {
            document.querySelectorAll('[data-view="setup"]').forEach(el => {
                if (ro) el.classList.add('hidden');
            });
        }
    }

    async function activateWorkspace(factoryId) {
        const session = getSession();
        if (!session) return;

        tabActiveFactoryId = null;
        const payload = await loadFactoryFromCloud(factoryId);
        applyPayloadToWorkingLocalStorage(payload, factoryId);
        writeTenantLocalPayload(factoryId, payload);
        tabActiveFactoryId = factoryId;

        if (typeof window.updateBuildingDropdowns === 'function') {
            window.updateBuildingDropdowns();
        }

        applyReadOnlyModeUI();
        triggerHostPageReload();
        subscribeFactoryRealtime(factoryId);
        startPresenceHeartbeat();
        subscribeUsersPresenceRealtime();
        subscribeSelfUserSecurityRealtime();
        if (session.role === 'admin') {
            subscribeAdminAuditLogsRealtime();
        }
        renderAuthHeaderControls();
        refreshMobileShellData();
        refreshQcPendingReminders();

        // First-Time Setup Check (Only prompt factory users when truly uninitialized & empty)
        const hasAnyData = Boolean(
            payload.initialized
            || (Array.isArray(payload.liquor_transactions) && payload.liquor_transactions.length > 0)
        );
        if (!isFrontendPage() && !hasAnyData && session.role === 'factory') {
            openFirstTimeSetupModal(payload);
        } else {
            closeModal('firstTimeSetupModal');
        }
    }

    // =========================================================================
    // 7. HOST HOOKS (Integrate seamlessly with index.html & dashboard.html)
    // =========================================================================
    function patchHostStorageHooks() {
        const scheduleDiffLogForFactory = (fId, beforeSnap) => {
            if (!fId || !beforeSnap) return;
            if (!pendingDiffBeforeMap[fId]) pendingDiffBeforeMap[fId] = beforeSnap;
            if (pendingDiffTimer) clearTimeout(pendingDiffTimer);
            pendingDiffTimer = setTimeout(async () => {
                pendingDiffTimer = null;
                const prevPayload = pendingDiffBeforeMap[fId];
                delete pendingDiffBeforeMap[fId];
                if (!prevPayload) return;
                const nextPayload = clonePayloadSnapshot(readTenantLocalPayload(fId));
                await recordWorkspaceChangeLog(fId, prevPayload, nextPayload);
            }, 90);
        };

        if (!window.__stockmsUnloadSyncBound) {
            window.__stockmsUnloadSyncBound = true;
            const flushImmediate = () => {
                if (isReadOnlySession()) return;
                const fId = tabActiveFactoryId;
                if (!fId || getActiveFactoryId() !== fId) return;
                try {
                    if (localStorage.getItem(WORKING_OWNER_KEY) !== fId) return;
                } catch (e) { return; }
                if (!(cloudSyncTimer || pendingDiffBeforeMap[fId])) return;
                const snap = readWorkingPayload(fId);
                writeTenantLocalPayload(fId, snap);
                if (snap.initialized) {
                    if (cloudSyncTimer) { clearTimeout(cloudSyncTimer); cloudSyncTimer = null; }
                    saveFactoryToCloudNow(fId, snap);
                    flushPendingWorkspaceDiff(fId);
                }
            };
            const retryDirtyOfflineOnReconnect = () => {
                if (isReadOnlySession()) return;
                const fId = tabActiveFactoryId || getActiveFactoryId();
                if (!fId) return;
                const localMeta = readTenantLocalPayload(fId);
                if (localMeta && localMeta._dirtyOffline === true && localMeta.initialized && !saveQueueByFactory[fId]) {
                    saveFactoryToCloudNow(fId, localMeta).catch(() => { });
                }
            };
            window.addEventListener('pagehide', flushImmediate);
            if (!isFrontendPage()) {
                window.addEventListener('beforeunload', (e) => {
                    if (isReadOnlySession()) return;
                    const fId = tabActiveFactoryId || getActiveFactoryId();
                    const inFlight = Boolean(cloudSyncTimer || (fId && (saveQueueByFactory[fId] || pendingSavePayloadByFactory[fId])));
                    if (inFlight) {
                        flushImmediate();
                        e.preventDefault();
                        e.returnValue = '';
                    }
                });
            }
            window.addEventListener('online', retryDirtyOfflineOnReconnect);
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'hidden') flushImmediate();
                else if (getSession()) {
                    publishUserPresence(true);
                    retryDirtyOfflineOnReconnect();
                }
            });
        }

        if (typeof window.saveData === 'function' && !window.saveData.__stockmsWrapped) {
            const origSaveData = window.saveData;
            const wrapped = function () {
                if (isReadOnlySession()) {
                    notifyReadOnlyBlocked();
                    return;
                }
                purgeLegacyLocalStorageBloat();
                const fId = getActiveFactoryId();
                const beforeSnap = (!isApplyingRollback && fId) ? (pendingDiffBeforeMap[fId] || clonePayloadSnapshot(readTenantLocalPayload(fId))) : null;
                const res = origSaveData.apply(this, arguments);
                try {
                    if (fId) {
                        localStorage.setItem(WORKING_OWNER_KEY, fId);
                        const metaRaw = localStorage.getItem(`${TENANT_PREFIX}${fId}::__meta`);
                        const meta = metaRaw ? JSON.parse(metaRaw) : {};
                        meta.initialized = true;
                        localStorage.setItem(`${TENANT_PREFIX}${fId}::__meta`, JSON.stringify(meta));
                    }
                    scheduleCloudSync();
                    refreshMobileShellData();
                    refreshQcPendingReminders();
                    if (!isApplyingRollback && fId && beforeSnap) {
                        scheduleDiffLogForFactory(fId, beforeSnap);
                    }
                } catch (e) { }
                return res;
            };
            wrapped.__stockmsWrapped = true;
            window.saveData = wrapped;
        }

        if (typeof window.saveCustomQCLimitsToStorage === 'function' && !window.saveCustomQCLimitsToStorage.__stockmsWrapped) {
            const origQcSave = window.saveCustomQCLimitsToStorage;
            const wrappedQc = function () {
                if (isReadOnlySession()) {
                    notifyReadOnlyBlocked();
                    return;
                }
                const fId = getActiveFactoryId();
                const beforeSnap = (!isApplyingRollback && fId) ? (pendingDiffBeforeMap[fId] || clonePayloadSnapshot(readTenantLocalPayload(fId))) : null;
                const res = origQcSave.apply(this, arguments);
                try {
                    scheduleCloudSync();
                    if (!isApplyingRollback && fId && beforeSnap) {
                        scheduleDiffLogForFactory(fId, beforeSnap);
                    }
                } catch (e) { }
                return res;
            };
            wrappedQc.__stockmsWrapped = true;
            window.saveCustomQCLimitsToStorage = wrappedQc;
        }

        // Hook BroadcastChannel scoped per group & active factory so multiple groups/tabs don't cross-leak
        if (typeof BroadcastChannel !== 'undefined' && !globalBcChannel) {
            try {
                globalBcChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
                globalBcChannel.onmessage = (event) => {
                    const data = event.data;
                    if (!data) return;
                    if (data.type === 'AUDIT_LOG_CREATED' && data.logEntry) {
                        const s = getSession();
                        if (s && s.role === 'admin') {
                            handleIncomingAuditLog(data.logEntry, true);
                        }
                        return;
                    }
                    if (data.type === 'PASSWORD_CHANGED' && data.username) {
                        if (data.envMode && data.envMode !== STOCKMS_ENV_MODE) return;
                        if (data.senderId && data.senderId === STOCKMS_TAB_ID) return;
                        const s = getSession();
                        if (s && s.username === data.username) {
                            forceLogoutDueToPasswordChange(data.username, data);
                        }
                        return;
                    }
                    if (data.type === 'USER_PRESENCE_HEARTBEAT' && data.entry?.username) {
                        onlineUsersMap[data.entry.username] = data.entry;
                        renderOnlinePresenceUI();
                        return;
                    }
                    const activeId = getActiveFactoryId();
                    if (data.senderId && data.senderId === STOCKMS_TAB_ID) return;
                    if (data.envMode && data.envMode !== STOCKMS_ENV_MODE) return;
                    if (data.type === 'FACTORY_SWITCHED' && data.factoryId) {
                        const s = getSession();
                        if (canViewAllFactories(s) && data.factoryId !== tabActiveFactoryId) {
                            activateWorkspace(data.factoryId);
                        }
                        return;
                    }
                    if (data.factoryId && activeId && data.factoryId !== activeId) {
                        return; // Ignore broadcast intended for a different factory username!
                    }
                    if (data.type === 'DATA_UPDATED' || data.type === 'QC_LIMITS_UPDATED') {
                        handleExternalWorkspaceSync(data.factoryId || activeId);
                    }
                };
            } catch (e) { }
        }

        if (!window.__stockmsLogsStorageListenerAttached) {
            window.__stockmsLogsStorageListenerAttached = true;
            window.addEventListener('storage', (ev) => {
                if (ev.key === PASSWORD_KICK_KEY && ev.newValue) {
                    try {
                        const kick = JSON.parse(ev.newValue);
                        if (!kick || !kick.username || kick.senderId === STOCKMS_TAB_ID) return;
                        if (kick.envMode && kick.envMode !== STOCKMS_ENV_MODE) return;
                        const s = getSession();
                        if (s && s.username === kick.username) {
                            forceLogoutDueToPasswordChange(kick.username, kick);
                        }
                    } catch (e) { }
                    return;
                }
                if (ev.key === LOCAL_USERS_KEY && ev.newValue) {
                    try {
                        const s = getSession();
                        if (s && s.username) {
                            const reg = getLocalUsersRegistry();
                            const rec = reg[s.username];
                            if (!rec || rec.active === false) {
                                forceLogoutDueToPasswordChange(s.username, { changedBy: 'ผู้ดูแลระบบ' });
                            } else {
                                const nextFp = getPasswordFingerprint(rec.passwordHash);
                                const nextVer = Number(rec.authVersion) || 1;
                                const nextChangedMs = Date.parse(rec.passwordChangedByUserAt || '0') || 0;
                                const myChangedMs = Date.parse(s.passwordChangedAt || '0') || 0;
                                if ((s.passwordHashFingerprint && nextFp && nextFp !== s.passwordHashFingerprint)
                                    || (s.authVersion && nextVer > Number(s.authVersion))
                                    || (nextChangedMs > 0 && myChangedMs > 0 && nextChangedMs > myChangedMs + 1000)) {
                                    forceLogoutDueToPasswordChange(s.username, { changedBy: 'ผู้ดูแลระบบหรือผู้ใช้งานอื่น' });
                                }
                            }
                        }
                    } catch (e) { }
                    return;
                }
                if (ev.key === SESSION_STORAGE_KEY) {
                    if (isHandlingPasswordKick) return;
                    const nextSession = getSession();
                    if (!nextSession) {
                        tabActiveFactoryId = null;
                        if (isFrontendPage() && typeof window.onStockMSLogout === 'function') {
                            window.onStockMSLogout();
                        } else if (!isFrontendPage()) {
                            document.getElementById('authLoginOverlay')?.classList.remove('hidden');
                        }
                    } else {
                        const nextActive = getActiveFactoryId();
                        if (nextActive && nextActive !== tabActiveFactoryId) {
                            activateWorkspace(nextActive);
                        }
                    }
                } else if (ev.key === LOCAL_AUDIT_LOGS_KEY) {
                    const s = getSession();
                    if (s && s.role === 'admin') {
                        const newest = readLocalAuditLogs()[0];
                        if (newest) handleIncomingAuditLog(newest, true);
                    }
                } else if (ev.key === SYNC_PULSE_KEY && ev.newValue) {
                    try {
                        const pulse = JSON.parse(ev.newValue);
                        if (!pulse || pulse.senderId === STOCKMS_TAB_ID) return;
                        if (pulse.envMode && pulse.envMode !== STOCKMS_ENV_MODE) return;
                        handleExternalWorkspaceSync(pulse.factoryId);
                    } catch (e) { }
                }
            });
        }
    }

    // =========================================================================
    // 8. FULLSCREEN (iOS + SEAMLESS CROSS-PAGE) & DYNAMIC MODAL STACK MANAGER
    // =========================================================================
    let topModalZIndex = 8700;

    function bringModalToFront(el) {
        if (!el || !el.style) return;
        topModalZIndex += 10;
        el.style.zIndex = String(topModalZIndex);
        // Keep SweetAlert2 containers above any dynamic modal
        document.querySelectorAll('.swal2-container').forEach(sw => {
            sw.style.zIndex = '999990';
        });
    }
    window.bringModalToFront = bringModalToFront;

    function installDynamicModalStackObserver() {
        if (window.__stockmsModalStackObserverBound || typeof MutationObserver === 'undefined') return;
        window.__stockmsModalStackObserverBound = true;
        const obs = new MutationObserver((mutations) => {
            for (const m of mutations) {
                const target = m.target;
                if (!target || target.nodeType !== 1) continue;
                if (m.type === 'attributes' && m.attributeName === 'class') {
                    const isModal = target.classList.contains('stockms-modal-backdrop')
                        || (target.id && /Modal$/i.test(target.id))
                        || target.classList.contains('kosmate-radial-overlay');
                    if (isModal && !target.classList.contains('hidden')) {
                        bringModalToFront(target);
                    }
                } else if (m.type === 'childList') {
                    m.addedNodes.forEach(node => {
                        if (node && node.nodeType === 1 && node.classList?.contains('swal2-container')) {
                            node.style.zIndex = '999990';
                        }
                    });
                }
            }
        });
        obs.observe(document.body, {
            attributes: true,
            attributeFilter: ['class'],
            subtree: true,
            childList: true
        });
    }

    function isImmersiveFullscreenActive() {
        if (window.parent && window.parent !== window) {
            try {
                if (window.parent.document.documentElement.classList.contains('stockms-immersive-fs')) return true;
                if (window.parent.document.fullscreenElement || window.parent.document.webkitFullscreenElement) return true;
            } catch (e) { }
        }
        const doc = document;
        const nativeFs = !!(doc.fullscreenElement || doc.webkitFullscreenElement || doc.msFullscreenElement);
        let pref = false;
        try { pref = localStorage.getItem(FULLSCREEN_PREF_KEY) === '1'; } catch (e) { }
        return nativeFs || pref || document.documentElement.classList.contains('stockms-immersive-fs');
    }

    function applyImmersiveFullscreenClasses(enabled) {
        document.documentElement.classList.toggle('stockms-immersive-fs', !!enabled);
        document.body.classList.toggle('stockms-immersive-fs', !!enabled);
        try {
            localStorage.setItem(FULLSCREEN_PREF_KEY, enabled ? '1' : '0');
        } catch (e) { }
        if (enabled && /iPhone|iPad|iPod/i.test(navigator.userAgent || '')) {
            setTimeout(() => { try { window.scrollTo(0, 1); } catch (e) { } }, 60);
        }
        updateFullscreenButtonState();
    }

    async function requestNativeFullscreenSafe(targetDocEl) {
        const el = targetDocEl || document.documentElement;
        try {
            if (el.requestFullscreen) { await el.requestFullscreen(); return true; }
            if (el.webkitRequestFullscreen) { el.webkitRequestFullscreen(); return true; }
            if (el.msRequestFullscreen) { el.msRequestFullscreen(); return true; }
        } catch (e) { }
        return false;
    }

    async function exitNativeFullscreenSafe(targetDoc) {
        const d = targetDoc || document;
        try {
            if (d.exitFullscreen) { await d.exitFullscreen(); return true; }
            if (d.webkitExitFullscreen) { d.webkitExitFullscreen(); return true; }
            if (d.msExitFullscreen) { d.msExitFullscreen(); return true; }
        } catch (e) { }
        return false;
    }

    async function toggleAppFullscreen() {
        if (window.parent && window.parent !== window && typeof window.parent.toggleAppFullscreen === 'function') {
            return window.parent.toggleAppFullscreen();
        }
        const currentlyActive = isImmersiveFullscreenActive();
        if (!currentlyActive) {
            applyImmersiveFullscreenClasses(true);
            const enteredNative = await requestNativeFullscreenSafe(document.documentElement);
            if (!enteredNative && typeof Swal !== 'undefined') {
                Swal.fire({
                    toast: true,
                    position: 'top',
                    icon: 'success',
                    title: 'เปิดโหมดเต็มหน้าจอแล้ว (หากใช้ iPhone แนะนำกด Share > Add to Home Screen เพื่อซ่อนแถบ Safari ถาวร)',
                    showConfirmButton: false,
                    timer: 2600
                });
            }
        } else {
            applyImmersiveFullscreenClasses(false);
            await exitNativeFullscreenSafe(document);
        }
        updateFullscreenButtonState();
    }
    window.toggleAppFullscreen = toggleAppFullscreen;

    function handleNativeFullscreenChange() {
        const doc = document;
        const nativeFs = !!(doc.fullscreenElement || doc.webkitFullscreenElement || doc.msFullscreenElement);
        if (!nativeFs && window.__stockmsWasNativeFs) {
            applyImmersiveFullscreenClasses(false);
        }
        window.__stockmsWasNativeFs = nativeFs;
        updateFullscreenButtonState();
    }
    document.addEventListener('fullscreenchange', handleNativeFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleNativeFullscreenChange);

    function updateFullscreenButtonState() {
        const isFs = isImmersiveFullscreenActive();
        document.querySelectorAll('.stockms-fs-icon').forEach(icon => {
            icon.className = `fas ${isFs ? 'fa-compress' : 'fa-expand'} stockms-fs-icon`;
        });
        document.querySelectorAll('.stockms-fs-label').forEach(lbl => {
            lbl.textContent = isFs ? 'ย่อจอ' : 'เต็มจอ';
        });
    }

    function restorePersistentFullscreen() {
        let pref = false;
        try { pref = localStorage.getItem(FULLSCREEN_PREF_KEY) === '1'; } catch (e) { }
        if (!pref) {
            updateFullscreenButtonState();
            return;
        }
        applyImmersiveFullscreenClasses(true);
        // Also try re-acquiring native Fullscreen API silently on next user interaction if browser exited it on reload
        if (window === window.top && !document.fullscreenElement && !document.webkitFullscreenElement) {
            const tryReacquire = async () => {
                if (localStorage.getItem(FULLSCREEN_PREF_KEY) === '1' && !document.fullscreenElement && !document.webkitFullscreenElement) {
                    await requestNativeFullscreenSafe(document.documentElement);
                    updateFullscreenButtonState();
                }
            };
            ['pointerdown', 'keydown'].forEach(evt => {
                window.addEventListener(evt, tryReacquire, { once: true, capture: true, passive: true });
            });
        }
    }

    function navigateSeamlessly(targetUrl) {
        if (!targetUrl) return;
        let resolved;
        try {
            resolved = new URL(targetUrl, window.location.href);
        } catch (e) {
            window.location.href = targetUrl;
            return;
        }
        if (resolved.origin !== window.location.origin) {
            window.location.href = targetUrl;
            return;
        }

        // Inside child host frame -> ask top host frame to switch or close seamlessly!
        if (window.parent && window.parent !== window && typeof window.parent.StockMSUI?.handleSeamlessHostNav === 'function') {
            window.parent.StockMSUI.handleSeamlessHostNav(resolved.pathname + resolved.search + resolved.hash);
            return;
        }

        // Top window: if fullscreen is active and navigating to the sibling page, host it in #stockmsSeamlessHostFrame so fullscreen NEVER breaks!
        if (isImmersiveFullscreenActive()) {
            handleSeamlessHostNav(resolved.pathname + resolved.search + resolved.hash);
            return;
        }

        window.location.href = resolved.pathname + resolved.search + resolved.hash;
    }

    function handleSeamlessHostNav(relUrl) {
        let resolved;
        try { resolved = new URL(relUrl, window.location.href); } catch (e) { window.location.href = relUrl; return; }
        const curFile = (window.location.pathname.split('/').pop() || 'index.html').toLowerCase();
        const dstFile = (resolved.pathname.split('/').pop() || 'index.html').toLowerCase();
        const frame = document.getElementById('stockmsSeamlessHostFrame');

        // If returning to the exact top-level page without extra query/hash, reveal top window & refresh
        if (frame && dstFile === curFile && !resolved.search && !resolved.hash) {
            frame.classList.add('hidden');
            try { frame.src = 'about:blank'; } catch (e) { }
            triggerHostPageReload();
            refreshMobileShellData();
            refreshQcPendingReminders();
            return;
        }

        if (frame) {
            frame.src = resolved.pathname + resolved.search + resolved.hash;
            frame.classList.remove('hidden');
            frame.style.zIndex = '9400';
            return;
        }
        window.location.href = resolved.pathname + resolved.search + resolved.hash;
    }

    function installSeamlessLinkInterceptor() {
        if (window.__stockmsLinkInterceptorBound) return;
        window.__stockmsLinkInterceptorBound = true;
        document.addEventListener('click', (e) => {
            const anchor = e.target?.closest?.('a[href]');
            if (!anchor) return;
            const href = anchor.getAttribute('href') || '';
            if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;
            if (/^(index\.html|dashboard\.html)/i.test(href.split('/').pop().split('?')[0].split('#')[0])) {
                if (isImmersiveFullscreenActive() || (window.parent && window.parent !== window)) {
                    e.preventDefault();
                    navigateSeamlessly(href);
                }
            }
        });
    }

    function toggleMobileAppLayout(forceDesktop) {
        if (forceDesktop === true) {
            document.body.classList.add('kosmate-force-desktop');
            document.body.classList.remove('kosmate-force-mobile', 'kosmate-tab-active');
        } else if (forceDesktop === false) {
            document.body.classList.remove('kosmate-force-desktop');
            document.body.classList.add('kosmate-force-mobile');
            switchMobileTab('home');
        } else {
            const isMobileNow = document.body.classList.contains('kosmate-force-mobile') || (window.innerWidth <= 900 && !document.body.classList.contains('kosmate-force-desktop'));
            toggleMobileAppLayout(isMobileNow);
        }
    }
    window.toggleMobileAppLayout = toggleMobileAppLayout;

    // =========================================================================
    // 9. AUTHENTICATION HANDLERS (Login, Logout, Self-Service Password, Admin)
    // =========================================================================
    async function performLogin(usernameRaw, plainPassword, rememberMe) {
        const username = parseUsername(usernameRaw);
        if (!username || !plainPassword) {
            throw new Error('กรุณากรอก Username และ Password ให้ครบถ้วน');
        }

        const reg = getLocalUsersRegistry();
        let localRecord = reg[username];

        // Establish Firebase Email/Password Auth session first so Firestore rules allow /users read
        const authRes = await authenticateFirebaseUser(username, plainPassword, localRecord?.authVersion || 1, localRecord);

        const explicitAuthReject = !authRes.ok && cloudAvailable && fbAuth && [
            'auth/wrong-password',
            'auth/invalid-credential',
            'auth/invalid-login-credentials',
            'auth/user-disabled',
            'auth/too-many-requests'
        ].includes(authRes.error);
        if (explicitAuthReject) {
            throw new Error(authRes.error === 'auth/too-many-requests'
                ? 'พยายามเข้าสู่ระบบผิดหลายครั้ง กรุณารอสักครู่แล้วลองใหม่อีกครั้ง'
                : (authRes.error === 'auth/user-disabled'
                    ? 'บัญชีผู้ใช้งานนี้ถูกระงับการใช้งาน'
                    : 'ชื่อผู้ใช้งานหรือรหัสผ่านไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง'));
        }

        let cloudUserDoc = authRes.cloudUserDoc || null;
        if (!cloudUserDoc && fbDb && authRes.ok) {
            try {
                let snap;
                try { snap = await fbDb.collection('users').doc(username).get({ source: 'server' }); }
                catch (sErr) { snap = await fbDb.collection('users').doc(username).get(); }
                if (snap.exists) cloudUserDoc = snap.data();
            } catch (e) {
                console.info('User doc fetch skipped:', e.code || e.message);
            }
        }

        const effectiveUser = cloudUserDoc || localRecord;
        if (!effectiveUser) {
            if (fbAuth && authRes.ok) { try { await fbAuth.signOut(); } catch (e) { } }
            throw new Error('ชื่อผู้ใช้งานหรือรหัสผ่านไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง');
        }
        if (effectiveUser.active === false) {
            if (fbAuth && authRes.ok) { try { await fbAuth.signOut(); } catch (e) { } }
            throw new Error('บัญชีผู้ใช้งานนี้ถูกระงับการใช้งาน');
        }

        const cloudHashBeforeHeal = cloudUserDoc?.passwordHash || effectiveUser.passwordHash || '';
        const cloudChangedBeforeHeal = cloudUserDoc?.passwordChangedByUserAt || cloudUserDoc?.updatedAt || '';
        let healPersisted = true;
        const candidateHash = hashPasswordWithSalt(plainPassword, effectiveUser.salt);
        if (candidateHash !== effectiveUser.passwordHash) {
            // Auto-heal split-brain accounts: Firebase Auth already proved password validity
            if (authRes.ok && (authRes.mode === 'email' || authRes.mode === 'email-versioned')) {
                const healedSalt = generateSalt(username);
                const healedHash = hashPasswordWithSalt(plainPassword, healedSalt);
                const healIso = new Date().toISOString();
                effectiveUser.salt = healedSalt;
                effectiveUser.passwordHash = healedHash;
                effectiveUser.authUid = authRes.uid || effectiveUser.authUid || '';
                effectiveUser.updatedAt = healIso;
                if (fbDb && cloudUserDoc) {
                    healPersisted = false;
                    try {
                        await fbDb.collection('users').doc(username).update({
                            salt: healedSalt,
                            passwordHash: healedHash,
                            authUid: authRes.uid || cloudUserDoc.authUid || '',
                            updatedAt: healIso
                        });
                        healPersisted = true;
                    } catch (healErr) {
                        if (healErr?.code === 'permission-denied') {
                            try {
                                await fbDb.collection('users').doc(username).update({
                                    salt: healedSalt,
                                    passwordHash: healedHash,
                                    updatedAt: healIso
                                });
                                healPersisted = true;
                            } catch (healErr2) {
                                console.warn('User credential heal note:', healErr2.code || healErr2.message);
                            }
                        } else {
                            console.warn('User credential heal note:', healErr.code || healErr.message);
                        }
                    }
                }
            } else {
                if (fbAuth && authRes.ok) { try { await fbAuth.signOut(); } catch (e) { } }
                throw new Error('ชื่อผู้ใช้งานหรือรหัสผ่านไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง');
            }
        }

        // Upgrade versioned Email/Password Firebase Auth when cloud doc carries newer authVersion
        if (fbAuth && authRes.ok && (Number(effectiveUser.authVersion) || 1) !== (Number(authRes.resolvedAuthVersion) || 1)) {
            const verEmail = buildAuthEmail(username, effectiveUser.authVersion || 1);
            const verPass = deriveFirebaseAuthSecret(username, plainPassword);
            try {
                const upgraded = await fbAuth.signInWithEmailAndPassword(verEmail, verPass);
                authRes.uid = upgraded.user.uid;
                authRes.mode = 'email-versioned';
            } catch (upErr) { /* Keep current authenticated email session */ }
        }

        // Sync verified record back to local registry & cloud binding
        reg[username] = effectiveUser;
        saveLocalUsersRegistry(reg);

        sessionStorage.removeItem('qc_power_user');
        isHandlingPasswordKick = false;
        const resolvedRole = ['admin', 'manager', 'factory'].includes(effectiveUser.role) ? effectiveUser.role : 'factory';
        const storedLastFactory = localStorage.getItem(ADMIN_LAST_FACTORY_KEY);
        const safeGroupFactory = (storedLastFactory && storedLastFactory !== 'admin' && reg[storedLastFactory]?.role !== 'manager')
            ? storedLastFactory
            : DEFAULT_FACTORY_ID;
        const sessionObj = {
            username: effectiveUser.username,
            displayName: effectiveUser.displayName || effectiveUser.username,
            role: resolvedRole,
            activeFactory: (resolvedRole === 'admin' || resolvedRole === 'manager') ? safeGroupFactory : effectiveUser.username,
            authUid: authRes.uid || '',
            authVersion: Number(effectiveUser.authVersion) || 1,
            passwordHashFingerprint: getPasswordFingerprint(healPersisted ? effectiveUser.passwordHash : cloudHashBeforeHeal),
            passwordChangedAt: healPersisted ? (effectiveUser.passwordChangedByUserAt || effectiveUser.updatedAt || '') : cloudChangedBeforeHeal,
            loginAt: new Date().toISOString()
        };
        saveSession(sessionObj, rememberMe);

        if (fbDb && authRes.ok && authRes.uid) {
            const nowIso = sessionObj.loginAt;
            const liveAuthEmail = fbAuth?.currentUser?.email || buildAuthEmail(username, effectiveUser.authVersion || 1);
            if (effectiveUser.authEmail !== liveAuthEmail) {
                effectiveUser.authEmail = liveAuthEmail;
                reg[username] = effectiveUser;
                saveLocalUsersRegistry(reg);
            }
            const syncUserDocToCloud = async () => {
                if (cloudUserDoc) {
                    const userPatch = {
                        authUid: authRes.uid,
                        onlineStatus: true,
                        lastSeenAt: nowIso,
                        updatedAt: nowIso
                    };
                    if (!cloudUserDoc.authEmail) {
                        userPatch.authEmail = liveAuthEmail;
                    }
                    if (!cloudUserDoc.authVersion) {
                        userPatch.authVersion = Number(effectiveUser.authVersion) || 1;
                    }
                    await fbDb.collection('users').doc(username).update(userPatch);
                } else {
                    const userPayload = {
                        username: effectiveUser.username,
                        displayName: effectiveUser.displayName || effectiveUser.username,
                        role: effectiveUser.role || 'factory',
                        passwordHash: effectiveUser.passwordHash,
                        salt: effectiveUser.salt,
                        authUid: authRes.uid,
                        authEmail: liveAuthEmail,
                        authVersion: Number(effectiveUser.authVersion) || 1,
                        active: effectiveUser.active !== false,
                        onlineStatus: true,
                        lastSeenAt: nowIso,
                        createdAt: effectiveUser.createdAt || nowIso,
                        updatedAt: nowIso,
                        createdBy: effectiveUser.createdBy || 'system'
                    };
                    await fbDb.collection('users').doc(username).set(userPayload);
                }
            };
            try {
                await syncUserDocToCloud();
            } catch (e) {
                // Retry once after forcing a fresh ID token (handles newly provisioned Auth accounts)
                try {
                    if (fbAuth?.currentUser) await fbAuth.currentUser.getIdToken(true);
                    await syncUserDocToCloud();
                } catch (e2) {
                    console.warn('User profile sync note:', e2.code || e2.message);
                }
            }
            if (effectiveUser.role === 'admin') {
                await ensureSeedUsersInFirestore();
            }
        }
        saveLocalPresenceEntry(sessionObj.username, sessionObj.displayName, sessionObj.role, sessionObj.activeFactory, true);
        await writeAuditLog('LOGIN', username, {
            category: 'auth',
            actionLabel: 'เข้าสู่ระบบ',
            summaryText: `ผู้ใช้ ${effectiveUser.displayName || username} (${username}) เข้าสู่ระบบ (${authRes.mode === 'local' ? 'แคชเครื่อง' : 'Cloud'})`,
            canRollback: false
        });

        document.body.classList.remove('stockms-locked');
        document.getElementById('authLoginOverlay')?.classList.add('hidden');
        await activateWorkspace(getActiveFactoryId());
        if (typeof window.handleQCUrlRouting === 'function') {
            try { window.handleQCUrlRouting(); } catch (e) { }
        }
    }

    async function performLogout() {
        const session = getSession();
        const activeFactory = tabActiveFactoryId;
        let ownerMatches = false;
        try { ownerMatches = !!(activeFactory && localStorage.getItem(WORKING_OWNER_KEY) === activeFactory); } catch (e) { }
        const hasPendingChanges = Boolean(cloudSyncTimer || (activeFactory && pendingDiffBeforeMap[activeFactory]));
        if (!isReadOnlySession(session)) {
            if (activeFactory && ownerMatches) {
                await flushPendingWorkspaceDiff(activeFactory);
            }
            if (cloudSyncTimer) {
                clearTimeout(cloudSyncTimer);
                cloudSyncTimer = null;
            }
            if (activeFactory && ownerMatches && hasPendingChanges) {
                const workingSnap = readWorkingPayload(activeFactory);
                if (workingSnap.initialized) {
                    await saveFactoryToCloudNow(activeFactory, workingSnap);
                }
            }
        } else if (cloudSyncTimer) {
            clearTimeout(cloudSyncTimer);
            cloudSyncTimer = null;
        }
        tabActiveFactoryId = null;
        if (unsubscribeFactorySnap) {
            try { unsubscribeFactorySnap(); } catch (e) { }
            unsubscribeFactorySnap = null;
        }
        if (unsubscribeAuditLogsSnap) {
            try { unsubscribeAuditLogsSnap(); } catch (e) { }
            unsubscribeAuditLogsSnap = null;
        }
        await publishUserPresence(false);
        stopPresenceHeartbeat();
        await writeAuditLog('LOGOUT', session?.username || 'unknown', {
            category: 'auth',
            actionLabel: 'ออกจากระบบ',
            summaryText: `ผู้ใช้ ${session?.username || '-'} ออกจากระบบ`,
            canRollback: false
        });
        if (fbAuth) {
            try { await fbAuth.signOut(); } catch (e) { }
        }
        ['firstTimeSetupModal', 'changePasswordModal', 'adminUserManagerModal', 'adminCompareModal',
            'adminAuditLogsModal', 'onlineUsersModal', 'qcPendingReminderModal', 'filterPaperModal', 'buildingDegreeManagerModal', 'stockmsSeamlessHostFrame',
            'dailyReportModal', 'stockLayoutModal',
            'masterSetupModal', 'auditReportModal', 'qcAnomalyModal', 'customQcParamModal', 'vizExpandModal', 'dispatchedAgingModal'].forEach(id => {
                document.getElementById(id)?.classList.add('hidden');
            });
        try { document.body.style.overflow = ''; } catch (e) { }
        document.querySelectorAll('.stockms-modal-backdrop').forEach(el => el.classList.add('hidden'));
        if (typeof Swal !== 'undefined' && typeof Swal.close === 'function') {
            try { Swal.close(); } catch (e) { }
        }

        document.body.classList.remove('stockms-readonly-mode');
        clearSession();
        clearWorkingLocalStorage();
        triggerHostPageReload();

        if (isFrontendPage()) {
            if (typeof window.onStockMSLogout === 'function') window.onStockMSLogout();
            return;
        }
        document.body.classList.add('stockms-locked');
        showLoginOverlay();
    }
    window.stockmsLogout = performLogout;

    async function changeOwnPassword(currentPwd, newPwd, confirmPwd) {
        const session = getSession();
        if (!session) return;
        if (!currentPwd || !newPwd || !confirmPwd) throw new Error('กรุณากรอกข้อมูลให้ครบทุกช่อง');
        if (newPwd !== confirmPwd) throw new Error('รหัสผ่านใหม่และการยืนยันไม่ตรงกัน');
        if (newPwd.length < 4) throw new Error('รหัสผ่านใหม่ต้องมีอย่างน้อย 4 ตัวอักษร');

        if (fbAuth && !fbAuth.currentUser) {
            await waitForFirebaseAuthRestore(2500);
        }

        const reg = getLocalUsersRegistry();
        let userDoc = reg[session.username];
        let cloudDocExisted = false;
        if (fbDb && fbAuth?.currentUser && !fbAuth.currentUser.isAnonymous) {
            try {
                let snap;
                try { snap = await fbDb.collection('users').doc(session.username).get({ source: 'server' }); }
                catch (sErr) { snap = await fbDb.collection('users').doc(session.username).get(); }
                if (snap.exists) {
                    userDoc = snap.data();
                    cloudDocExisted = true;
                }
            } catch (e) { }
        }
        if (!userDoc) throw new Error('ไม่พบข้อมูลบัญชี');

        // When offline, validate against local hash; when online, Firebase Auth reauthenticate/probe is authoritative
        if (!fbAuth || !cloudAvailable) {
            const checkHash = hashPasswordWithSalt(currentPwd, userDoc.salt);
            if (checkHash !== userDoc.passwordHash) {
                throw new Error('รหัสผ่านปัจจุบันไม่ถูกต้อง');
            }
        }

        const oldAuthPass = deriveFirebaseAuthSecret(session.username, currentPwd);
        const newSalt = generateSalt(session.username);
        const newHash = hashPasswordWithSalt(newPwd, newSalt);
        const newAuthPass = deriveFirebaseAuthSecret(session.username, newPwd);
        const nowIso = new Date().toISOString();

        // Ensure live active non-revoked Firebase Auth session & re-authenticate before updating password
        let authUpdated = false;
        if (fbAuth && cloudAvailable) {
            if (!fbAuth.currentUser || fbAuth.currentUser.isAnonymous) {
                const loginRes = await authenticateFirebaseUser(session.username, currentPwd, userDoc.authVersion || 1, userDoc);
                if (!loginRes.ok || !fbAuth.currentUser || fbAuth.currentUser.isAnonymous) {
                    throw new Error('รหัสผ่านปัจจุบันไม่ถูกต้อง หรือไม่สามารถยืนยันตัวตนกับระบบกลางได้');
                }
                if (loginRes.cloudUserDoc) {
                    userDoc = loginRes.cloudUserDoc;
                    cloudDocExisted = true;
                }
            }
            const curEmail = fbAuth.currentUser.email || buildAuthEmail(session.username, userDoc.authVersion || 1);
            try {
                if (typeof firebase !== 'undefined' && firebase.auth?.EmailAuthProvider?.credential) {
                    const cred = firebase.auth.EmailAuthProvider.credential(curEmail, oldAuthPass);
                    await fbAuth.currentUser.reauthenticateWithCredential(cred);
                }
            } catch (reauthErr) {
                const code = reauthErr?.code || '';
                if (code === 'auth/wrong-password' || code === 'auth/invalid-credential' || code === 'auth/invalid-login-credentials' || code === 'auth/user-mismatch') {
                    // Retry once via version probe in case session held a stale .vN email
                    const relog = await authenticateFirebaseUser(session.username, currentPwd, userDoc.authVersion || 1, userDoc);
                    if (!relog.ok || !fbAuth.currentUser) {
                        throw new Error('รหัสผ่านปัจจุบันไม่ถูกต้อง');
                    }
                    if (relog.cloudUserDoc) {
                        userDoc = relog.cloudUserDoc;
                        cloudDocExisted = true;
                    }
                } else {
                    throw new Error('ไม่สามารถยืนยันสิทธิ์ก่อนเปลี่ยนรหัสผ่านได้ (' + (code || sanitizeCloudErrorMessage(reauthErr)) + ')');
                }
            }
            try {
                await fbAuth.currentUser.updatePassword(newAuthPass);
                await fbAuth.currentUser.getIdToken(true);
                authUpdated = true;
            } catch (upErr) {
                throw new Error('อัปเดตรหัสผ่านเข้าระบบกลางไม่สำเร็จ (' + (upErr?.code || sanitizeCloudErrorMessage(upErr) || 'error') + ')');
            }
        }

        // Pause self-security snapshot while updating own user doc so Firestore's echo never self-kicks mid-flight
        const prevHandlingKick = isHandlingPasswordKick;
        isHandlingPasswordKick = true;
        if (unsubscribeSelfUserSnap) {
            try { unsubscribeSelfUserSnap(); } catch (e) { }
            unsubscribeSelfUserSnap = null;
        }
        let cloudDocSynced = false;
        try {
            // Sync metadata to Firestore /users/{username}; if live Console rules reject with permission-denied,
            // keep Firebase Auth credential updated so login across all devices still works cleanly.
            if (fbDb && fbAuth?.currentUser && !fbAuth.currentUser.isAnonymous) {
                const userRef = fbDb.collection('users').doc(session.username);
                if (!cloudDocExisted) {
                    try {
                        const checkSnap = await userRef.get({ source: 'server' });
                        if (checkSnap.exists) {
                            cloudDocExisted = true;
                            userDoc = checkSnap.data();
                        }
                    } catch (e) { }
                }
                const fullPatch = {
                    salt: newSalt,
                    passwordHash: newHash,
                    authUid: fbAuth.currentUser.uid,
                    updatedAt: nowIso,
                    passwordChangedByUserAt: nowIso
                };
                if (cloudDocExisted) {
                    if (!userDoc.authEmail && fbAuth.currentUser.email) fullPatch.authEmail = fbAuth.currentUser.email;
                    if (!userDoc.authVersion) fullPatch.authVersion = Number(userDoc.authVersion) || 1;
                }
                try {
                    if (cloudDocExisted) {
                        try {
                            await userRef.update(fullPatch);
                            cloudDocSynced = true;
                        } catch (uErr) {
                            if (uErr?.code === 'permission-denied') {
                                try {
                                    await userRef.update({
                                        salt: newSalt,
                                        passwordHash: newHash,
                                        authUid: fbAuth.currentUser.uid,
                                        updatedAt: nowIso
                                    });
                                    cloudDocSynced = true;
                                } catch (uErr2) {
                                    if (uErr2?.code === 'permission-denied') {
                                        await userRef.update({
                                            salt: newSalt,
                                            passwordHash: newHash,
                                            updatedAt: nowIso
                                        });
                                        cloudDocSynced = true;
                                    } else {
                                        throw uErr2;
                                    }
                                }
                            } else {
                                throw uErr;
                            }
                        }
                    } else {
                        await userRef.set({
                            username: session.username,
                            displayName: (String(userDoc.displayName || session.username).trim().slice(0, 100) || session.username),
                            role: ['admin', 'manager', 'factory'].includes(userDoc.role) ? userDoc.role : 'factory',
                            salt: newSalt,
                            passwordHash: newHash,
                            authUid: fbAuth.currentUser.uid,
                            authEmail: fbAuth.currentUser.email || buildAuthEmail(session.username, userDoc.authVersion || 1),
                            authVersion: Number(userDoc.authVersion) || 1,
                            active: userDoc.active !== false,
                            createdAt: userDoc.createdAt || nowIso,
                            updatedAt: nowIso,
                            createdBy: userDoc.createdBy || 'system',
                            passwordChangedByUserAt: nowIso
                        });
                        cloudDocSynced = true;
                    }
                } catch (dbErr) {
                    if (authUpdated && dbErr?.code === 'permission-denied') {
                        console.info('User doc mirror skipped (permission-denied); cloud auth credential updated');
                    } else {
                        if (authUpdated) {
                            try { await fbAuth.currentUser.updatePassword(oldAuthPass); } catch (rbErr) { }
                        }
                        throw new Error(`ไม่สามารถบันทึกรหัสผ่านใหม่ลงฐานข้อมูลกลางได้ (${dbErr?.code || sanitizeCloudErrorMessage(dbErr) || 'sync-failed'})`);
                    }
                }
            }

            const updatedDoc = {
                ...userDoc,
                salt: newSalt,
                passwordHash: newHash,
                authUid: fbAuth?.currentUser?.uid || userDoc.authUid || '',
                updatedAt: nowIso,
                passwordChangedByUserAt: nowIso
            };
            reg[session.username] = updatedDoc;
            saveLocalUsersRegistry(reg);

            // Refresh active session fingerprint in-place so this tab stays authenticated without bouncing
            const curSession = getSession();
            if (curSession && curSession.username === session.username) {
                const updatedSession = {
                    ...curSession,
                    authUid: fbAuth?.currentUser?.uid || curSession.authUid || '',
                    authVersion: Number(updatedDoc.authVersion) || curSession.authVersion || 1,
                    passwordHashFingerprint: cloudDocSynced ? getPasswordFingerprint(newHash) : curSession.passwordHashFingerprint,
                    passwordChangedAt: cloudDocSynced ? nowIso : (curSession.passwordChangedAt || '')
                };
                const wasPersistent = Boolean(localStorage.getItem(SESSION_STORAGE_KEY));
                saveSession(updatedSession, wasPersistent);
            }

            await writeAuditLog('PASSWORD_CHANGE_SELF', session.username, {
                category: 'auth',
                actionLabel: 'เปลี่ยนรหัสผ่านเอง',
                summaryText: `ผู้ใช้ ${session.username} เปลี่ยนรหัสผ่านด้วยตนเอง`,
                canRollback: false
            });

            // Notify OTHER open tabs/devices for this account to re-login with the new password
            broadcastPasswordChangedKick(session.username, {
                changedBy: session.username,
                authVersion: Number(updatedDoc.authVersion) || 1,
                passwordHashFingerprint: getPasswordFingerprint(newHash),
                passwordChangedAt: nowIso
            });
            return { kickedSelf: false, cloudDocSynced, username: session.username };
        } finally {
            isHandlingPasswordKick = prevHandlingKick;
            if (getSession()?.username === session.username) {
                subscribeSelfUserSecurityRealtime();
            }
        }
    }

    async function adminCreateOrResetUser({ usernameRaw, displayName, password, role, isEdit }) {
        const session = getSession();
        if (!session || session.role !== 'admin') {
            throw new Error('สิทธิ์เฉพาะ Admin เท่านั้น');
        }
        const username = parseUsername(usernameRaw);
        if (!username || !isValidStockmsUsername(username)) {
            throw new Error('Username ต้องมีความยาว 2-32 ตัว ใช้ตัวอักษรอังกฤษพิมพ์เล็ก ตัวเลข จุด (.) ขีด (-) หรือ (_) และห้ามมีรูปแบบ .v ตามด้วยตัวเลข');
        }
        if (!password || password.length < 4) throw new Error('รหัสผ่านต้องมีอย่างน้อย 4 ตัวอักษร');

        const reg = getLocalUsersRegistry();
        let existing = reg[username];
        if (!isEdit && existing) {
            throw new Error(`Username "${username}" มีอยู่ในระบบแล้ว (หากต้องการเปลี่ยนรหัสผ่าน ให้กดปุ่มรีเซ็ตรหัสผ่าน)`);
        }

        let cloudExisting = null;
        if (fbDb && fbAuth?.currentUser) {
            try {
                let uSnap;
                try { uSnap = await fbDb.collection('users').doc(username).get({ source: 'server' }); }
                catch (sErr) { uSnap = await fbDb.collection('users').doc(username).get(); }
                if (uSnap.exists) {
                    cloudExisting = uSnap.data();
                    if (!existing) existing = cloudExisting;
                }
            } catch (e) { }
        }

        const baseVer = Math.max(Number(existing?.authVersion) || 0, Number(cloudExisting?.authVersion) || 0);
        let nextVersion = existing ? (Math.max(1, baseVer) + 1) : 1;
        const salt = generateSalt(username);
        const passwordHash = hashPasswordWithSalt(password, salt);
        let authEmail = buildAuthEmail(username, nextVersion);
        const derivedAuthPwd = deriveFirebaseAuthSecret(username, password);
        let assignedUid = existing?.authUid || '';
        const nowIso = new Date().toISOString();

        // Provision Firebase Auth credential on secondary app so Admin stays logged in!
        try {
            const secAuth = getSecondaryAuth();
            if (secAuth) {
                for (let attempt = 0; attempt < 10; attempt++) {
                    authEmail = buildAuthEmail(username, nextVersion);
                    try {
                        const cred = await secAuth.createUserWithEmailAndPassword(authEmail, derivedAuthPwd);
                        assignedUid = cred.user.uid;
                        await secAuth.signOut();
                        break;
                    } catch (createErr) {
                        if (createErr?.code === 'auth/email-already-in-use' && attempt < 9) {
                            nextVersion++;
                            continue;
                        }
                        console.info('Secondary cloud auth provision note:', createErr.code || 'skipped');
                        break;
                    }
                }
            }
        } catch (e) {
            console.info('Secondary cloud auth provision note:', e.code || 'skipped');
        }

        const safeRole = ['admin', 'manager', 'factory'].includes(role) ? role : (['admin', 'manager', 'factory'].includes(existing?.role) ? existing.role : 'factory');
        const userDoc = {
            username,
            displayName: (displayName || existing?.displayName || `โรงงาน ${username.toUpperCase()}`).trim(),
            role: existing?.role === 'admin' && username === 'admin' ? 'admin' : safeRole,
            salt,
            passwordHash,
            authVersion: nextVersion,
            authEmail,
            authUid: assignedUid,
            active: true,
            createdAt: existing?.createdAt || nowIso,
            updatedAt: nowIso,
            passwordChangedByUserAt: nowIso,
            createdBy: existing?.createdBy || session.username
        };

        reg[username] = userDoc;
        saveLocalUsersRegistry(reg);

        if (fbDb && fbAuth?.currentUser) {
            try {
                const uRef = fbDb.collection('users').doc(username);
                const uSnap = await uRef.get();
                if (uSnap.exists) {
                    await uRef.update({
                        displayName: userDoc.displayName,
                        role: userDoc.role,
                        salt: userDoc.salt,
                        passwordHash: userDoc.passwordHash,
                        authVersion: userDoc.authVersion,
                        authEmail: userDoc.authEmail,
                        authUid: userDoc.authUid,
                        active: true,
                        updatedAt: userDoc.updatedAt,
                        passwordChangedByUserAt: nowIso
                    });
                } else {
                    await uRef.set(userDoc);
                }
                // Ensure factory doc exists for factory users
                if (userDoc.role === 'factory') {
                    const fRef = fbDb.collection('factories').doc(username);
                    const fSnap = await fRef.get();
                    if (!fSnap.exists) {
                        const initPayload = getDefaultFactoryPayload(username, userDoc.displayName);
                        await fRef.set({
                            username,
                            factoryName: userDoc.displayName,
                            initialized: false,
                            updatedAt: userDoc.updatedAt,
                            updatedBy: session.username,
                            summary: computeFactoryAnalytics(initPayload),
                            tankConfig: {},
                            activeTanks: initPayload.active_tanks,
                            planningData: initPayload.planning_data,
                            customTanks: initPayload.custom_tanks,
                            customBuildings: initPayload.custom_buildings,
                            globalSettings: initPayload.global_settings,
                            tankSettingsHistory: [],
                            customQCLimits: {}
                        });
                    }
                }
            } catch (e) {
                console.info('Cloud user provision skipped:', e.code || e.message);
            }
        }
        await writeAuditLog(isEdit ? 'ADMIN_RESET_PASSWORD' : 'ADMIN_CREATE_USER', username, {
            category: 'auth',
            actionLabel: isEdit ? 'Admin รีเซ็ตรหัสผ่าน' : 'Admin สร้างบัญชีใหม่',
            summaryText: `${isEdit ? 'รีเซ็ตรหัสผ่าน' : 'สร้างบัญชี'} ${username} (${userDoc.displayName}, Role: ${userDoc.role})`,
            canRollback: false
        });
        if (isEdit) {
            broadcastPasswordChangedKick(username, {
                changedBy: session.username,
                authVersion: nextVersion,
                passwordHashFingerprint: getPasswordFingerprint(passwordHash),
                passwordChangedAt: nowIso
            });
        }
        await renderAuthHeaderControls();
        return { kickedSelf: Boolean(isEdit && username === session.username), username, userDoc };
    }

    async function adminUpdateExistingUser({ originalUsernameRaw, usernameRaw, displayName, password, role }) {
        const session = getSession();
        if (!session || session.role !== 'admin') {
            throw new Error('สิทธิ์เฉพาะ Admin เท่านั้น');
        }
        const origUsername = parseUsername(originalUsernameRaw);
        const newUsername = parseUsername(usernameRaw);
        if (!origUsername || !newUsername || !isValidStockmsUsername(newUsername)) {
            throw new Error('Username ต้องมีความยาว 2-32 ตัว ใช้ตัวอักษรอังกฤษพิมพ์เล็ก ตัวเลข จุด (.) ขีด (-) หรือ (_) และห้ามมีรูปแบบ .v ตามด้วยตัวเลข');
        }
        const reg = getLocalUsersRegistry();
        const existing = reg[origUsername];
        if (!existing) throw new Error(`ไม่พบบัญชี "${origUsername}" ในระบบ`);

        if (origUsername === 'admin' && newUsername !== 'admin') {
            throw new Error('บัญชีผู้ดูแลหลัก "admin" ไม่สามารถเปลี่ยน Username ได้');
        }
        if (origUsername === 'admin' && role !== 'admin') {
            throw new Error('บัญชีผู้ดูแลหลัก "admin" ต้องมีสิทธิ์เป็น Admin เท่านั้น');
        }
        if (newUsername !== origUsername && reg[newUsername]) {
            throw new Error(`Username "${newUsername}" ถูกใช้งานแล้ว กรุณาใช้ชื่ออื่น`);
        }
        if (password && password.length < 4) {
            throw new Error('รหัสผ่านต้องมีอย่างน้อย 4 ตัวอักษร');
        }

        const nowIso = new Date().toISOString();
        const isRename = newUsername !== origUsername;
        const effectiveRole = (newUsername === 'admin')
            ? 'admin'
            : (['admin', 'manager', 'factory'].includes(role) ? role : (['admin', 'manager', 'factory'].includes(existing.role) ? existing.role : 'factory'));
        const effectiveDisplay = (displayName || existing.displayName || newUsername).trim();

        let cloudExisting = null;
        if (fbDb && fbAuth?.currentUser) {
            try {
                let uSnap;
                try { uSnap = await fbDb.collection('users').doc(origUsername).get({ source: 'server' }); }
                catch (sErr) { uSnap = await fbDb.collection('users').doc(origUsername).get(); }
                if (uSnap.exists) cloudExisting = uSnap.data();
            } catch (e) { }
        }

        let nextSalt = existing.salt;
        let nextHash = existing.passwordHash;
        const baseVer = Math.max(Number(existing.authVersion) || 1, Number(cloudExisting?.authVersion) || 1);
        let nextVer = isRename ? 1 : baseVer;
        let nextAuthEmail = existing.authEmail || buildAuthEmail(newUsername, nextVer);
        let assignedUid = existing.authUid || '';
        const pwdChanged = Boolean(password && password.length >= 4);

        if (pwdChanged) {
            nextVer = isRename ? 1 : (baseVer + 1);
            nextSalt = generateSalt(newUsername);
            nextHash = hashPasswordWithSalt(password, nextSalt);
            nextAuthEmail = buildAuthEmail(newUsername, nextVer);
            try {
                const secAuth = getSecondaryAuth();
                if (secAuth) {
                    const derivedPwd = deriveFirebaseAuthSecret(newUsername, password);
                    for (let attempt = 0; attempt < 10; attempt++) {
                        nextAuthEmail = buildAuthEmail(newUsername, nextVer);
                        try {
                            const cred = await secAuth.createUserWithEmailAndPassword(nextAuthEmail, derivedPwd);
                            assignedUid = cred.user.uid;
                            await secAuth.signOut();
                            break;
                        } catch (createErr) {
                            if (createErr?.code === 'auth/email-already-in-use' && attempt < 9) {
                                nextVer++;
                                continue;
                            }
                            console.info('Secondary cloud auth update note:', createErr.code || 'skipped');
                            break;
                        }
                    }
                }
            } catch (e) {
                console.info('Secondary cloud auth update note:', e.code || 'skipped');
            }
        } else if (isRename) {
            throw new Error('เมื่อเปลี่ยน Username กรุณากรอกรหัสผ่านใหม่ (อย่างน้อย 4 ตัวอักษร) เพื่อสร้างรหัสยืนยันบัญชีใหม่');
        }

        const updatedDoc = {
            username: newUsername,
            displayName: effectiveDisplay,
            role: effectiveRole,
            salt: nextSalt,
            passwordHash: nextHash,
            authVersion: nextVer,
            authEmail: nextAuthEmail,
            authUid: assignedUid,
            active: existing.active !== false,
            createdAt: existing.createdAt || nowIso,
            updatedAt: nowIso,
            passwordChangedByUserAt: pwdChanged ? nowIso : (existing.passwordChangedByUserAt || nowIso),
            createdBy: existing.createdBy || session.username
        };

        if (isRename) {
            // Migrate local tenant payload
            const oldPayload = readTenantLocalPayload(origUsername);
            oldPayload.username = newUsername;
            oldPayload.factoryName = effectiveDisplay;
            writeTenantLocalPayload(newUsername, oldPayload);
            try { localStorage.removeItem(`${TENANT_PREFIX}${origUsername}::__meta`); } catch (e) { }
            TENANT_KEYS.forEach(k => { try { localStorage.removeItem(`${TENANT_PREFIX}${origUsername}::${k}`); } catch (e) { } });
            delete reg[origUsername];
        }
        reg[newUsername] = updatedDoc;
        saveLocalUsersRegistry(reg);

        // Migrate cloud Firestore docs if connected
        if (fbDb && fbAuth?.currentUser) {
            try {
                await fbDb.collection('users').doc(newUsername).set(updatedDoc, { merge: true });
                if (effectiveRole === 'factory') {
                    if (isRename) {
                        const oldFRef = fbDb.collection('factories').doc(origUsername);
                        const oldFSnap = await oldFRef.get();
                        const newFRef = fbDb.collection('factories').doc(newUsername);
                        const baseData = oldFSnap.exists ? oldFSnap.data() : {};
                        await newFRef.set({
                            ...baseData,
                            username: newUsername,
                            factoryName: effectiveDisplay,
                            updatedAt: nowIso,
                            updatedBy: session.username
                        }, { merge: true });
                        if (oldFSnap.exists && typeof firebase !== 'undefined' && firebase.firestore?.FieldPath) {
                            const docId = firebase.firestore.FieldPath.documentId();
                            const oldChunks = await oldFRef.collection('chunks').where(docId, '>=', 'chunk_').where(docId, '<', 'chunk`').get();
                            for (const cDoc of oldChunks.docs) {
                                await newFRef.collection('chunks').doc(cDoc.id).set(cDoc.data());
                                try { await cDoc.ref.delete(); } catch (e) { }
                            }
                            await oldFRef.delete();
                        }
                    } else {
                        const curRef = fbDb.collection('factories').doc(newUsername);
                        const curSnap = await curRef.get();
                        if (curSnap.exists) {
                            await curRef.set({
                                factoryName: effectiveDisplay,
                                updatedAt: nowIso,
                                updatedBy: session.username
                            }, { merge: true });
                        } else {
                            await curRef.set({
                                username: newUsername,
                                factoryName: effectiveDisplay,
                                initialized: false,
                                updatedAt: nowIso,
                                updatedBy: session.username
                            });
                        }
                    }
                }
                if (isRename) {
                    try { await fbDb.collection('users').doc(origUsername).delete(); } catch (e) { }
                    try { await fbDb.collection('presence').doc(origUsername).delete(); } catch (e) { }
                }
            } catch (e) {
                console.info('Cloud user edit sync note:', e.code || e.message);
            }
        }

        // If currently viewing the renamed factory, switch session factory pointer cleanly
        if (isRename && getActiveFactoryId() === origUsername) {
            session.activeFactory = newUsername;
            localStorage.setItem(ADMIN_LAST_FACTORY_KEY, newUsername);
            saveSession(session, !!localStorage.getItem(SESSION_STORAGE_KEY));
            await activateWorkspace(newUsername);
        }

        await writeAuditLog('ADMIN_EDIT_USER', newUsername, {
            category: 'auth',
            actionLabel: 'Admin แก้ไขข้อมูลผู้ใช้งาน',
            summaryText: `แก้ไขบัญชี ${isRename ? `${origUsername} -> ${newUsername}` : newUsername} (${effectiveDisplay}, Role: ${effectiveRole}${password ? ', อัปเดตรหัสผ่าน' : ''})`,
            canRollback: false
        });
        if (pwdChanged || isRename) {
            broadcastPasswordChangedKick(origUsername, {
                changedBy: session.username,
                authVersion: nextVer,
                passwordHashFingerprint: getPasswordFingerprint(nextHash),
                passwordChangedAt: nowIso
            });
            if (isRename) {
                broadcastPasswordChangedKick(newUsername, {
                    changedBy: session.username,
                    authVersion: nextVer,
                    passwordHashFingerprint: getPasswordFingerprint(nextHash),
                    passwordChangedAt: nowIso
                });
            }
        }
        await renderAuthHeaderControls();
        return {
            ...updatedDoc,
            __passwordChanged: pwdChanged,
            __kickedSelf: Boolean(pwdChanged && newUsername === session.username)
        };
    }

    async function loadAllUsersList() {
        if (!isAdminSession()) return [];
        const reg = getLocalUsersRegistry();
        if (fbDb && fbAuth?.currentUser) {
            try {
                const snap = await fbDb.collection('users').get();
                snap.forEach(doc => {
                    const d = doc.data();
                    if (d && d.username) reg[d.username] = d;
                });
                saveLocalUsersRegistry(reg);
            } catch (e) { }
        }
        return Object.values(reg).sort((a, b) => {
            if (a.role === 'admin' && b.role !== 'admin') return -1;
            if (b.role === 'admin' && a.role !== 'admin') return 1;
            return a.username.localeCompare(b.username);
        });
    }

    async function loadAccessibleFactoriesList(prefetchedFactoriesMap = null) {
        const s = getSession();
        if (s && s.role === 'admin') {
            const users = await loadAllUsersList();
            return users.filter(u => u.role === 'factory');
        }
        // Manager (and non-admin) reads /factories (no PII) merged with seed factory metadata — never reads other /users docs!
        const nonFactoryIds = new Set(
            SEED_USERS_SPEC.filter(u => u.role !== 'factory').map(u => u.username)
        );
        nonFactoryIds.add('admin');
        if (s && s.role === 'manager' && s.username) nonFactoryIds.add(s.username);
        const byId = {};
        SEED_USERS_SPEC.filter(u => u.role === 'factory').forEach(u => {
            byId[u.username] = { username: u.username, displayName: u.displayName || u.username, role: 'factory', active: true };
        });
        const absorbMap = (mapObj) => {
            Object.entries(mapObj || {}).forEach(([docId, d]) => {
                const uname = d?.username || docId;
                if (!uname || nonFactoryIds.has(uname)) return;
                byId[uname] = {
                    username: uname,
                    displayName: d?.factoryName || byId[uname]?.displayName || uname,
                    role: 'factory',
                    active: true
                };
            });
        };
        if (prefetchedFactoriesMap && typeof prefetchedFactoriesMap === 'object') {
            absorbMap(prefetchedFactoriesMap);
        } else if (fbDb && fbAuth?.currentUser && canViewAllFactories(s)) {
            try {
                const snap = await withCloudTimeout(fbDb.collection('factories').get(), 10000, 'timeout');
                const fetched = {};
                snap.forEach(doc => { fetched[doc.id] = doc.data() || {}; });
                absorbMap(fetched);
            } catch (e) { }
        }
        return Object.values(byId).sort((a, b) => a.username.localeCompare(b.username));
    }

    function hasFactoryData(r) {
        const a = r?.analytics || {};
        return (Number(a.totalVol) || 0) > 0
            || (Number(a.txCount) || 0) > 0
            || (Number(a.prod30d) || 0) > 0
            || (Number(a.prodTotal) || 0) > 0
            || (Number(a.pack30d) || 0) > 0
            || (Number(a.packTotal) || 0) > 0
            || (Number(a.filterPaperStockTotal) || 0) > 0
            || (Number(a.filterPaperRateAvg) || 0) > 0
            || (Number(a.filterPaperRateLatest) || 0) > 0;
    }

    async function loadAllFactoriesComparison(forceRefresh = false) {
        // 5-minute in-memory cache + strictly read pre-computed parent doc summary ONLY (single /factories fetch, 0 chunk reads, 0 auto-writes!)
        const curSession = getSession();
        if (!canViewAllFactories(curSession)) return [];
        if (!forceRefresh && Array.isArray(adminCompareCacheRows) && (Date.now() - adminCompareCacheAt) < 300000) {
            return adminCompareCacheRows;
        }
        const results = [];

        let cloudFactoriesMap = {};
        if (fbDb && fbAuth?.currentUser) {
            try {
                const snap = await withCloudTimeout(fbDb.collection('factories').get(), 10000, 'timeout');
                let totalBytes = 0;
                snap.forEach(doc => {
                    const d = doc.data() || {};
                    cloudFactoriesMap[doc.id] = d;
                    try { totalBytes += JSON.stringify(d).length; } catch (e) { }
                });
                trackQuotaOp({ reads: Math.max(1, snap.size), egressBytes: totalBytes });
            } catch (e) { }
        }

        const factoryUsers = await loadAccessibleFactoriesList(cloudFactoriesMap);

        for (const u of factoryUsers) {
            const cDoc = cloudFactoriesMap[u.username];
            const activeNow = getActiveFactoryId();
            let analytics;
            if (activeNow === u.username) {
                const livePayload = readWorkingPayload(u.username);
                analytics = computeFactoryAnalytics(livePayload);
                const mChunks = cDoc?.planningData?.chunkManifest?.chunks;
                analytics.liveChunkCount = mChunks ? Object.keys(mChunks).length : (Number(cDoc?.summary?.liveChunkCount) || splitTransactionsIntoMonthlyChunks(livePayload.liquor_transactions).length);
                analytics.chunkSchema = cDoc?.planningData?.chunkManifest?.schema || cDoc?.summary?.chunkSchema || 'legacy';
                analytics.estStorageKB = Number(cDoc?.summary?.estStorageKB) || Math.round(((livePayload.liquor_transactions?.length || 0) * 1.45) + 35);
            } else if (cDoc && cDoc.summary) {
                const mChunks = cDoc?.planningData?.chunkManifest?.chunks;
                const manifestBytes = mChunks
                    ? Object.values(mChunks).reduce((s, h) => s + (Number(String(h || '').split(':')[0]) || 0), 0)
                    : 0;
                analytics = {
                    ...cDoc.summary,
                    username: u.username,
                    factoryName: u.displayName || cDoc.factoryName || u.username,
                    initialized: !!(cDoc.initialized || (cDoc.summary && Number(cDoc.summary.txCount) > 0)),
                    updatedAt: cDoc.updatedAt || null,
                    liveChunkCount: mChunks ? Object.keys(mChunks).length : (Number(cDoc.summary.liveChunkCount) || 0),
                    chunkSchema: cDoc?.planningData?.chunkManifest?.schema || cDoc.summary.chunkSchema || 'legacy',
                    estStorageKB: Number(cDoc.summary.estStorageKB) || (manifestBytes > 0 ? Math.round((manifestBytes + 35000) / 1024) : Math.round(((Number(cDoc.summary.txCount) || 0) * 1.45) + 35))
                };
            } else {
                const localPayload = IS_STAGING ? await readOfflineFallbackPayload(u.username) : readTenantLocalPayload(u.username);
                analytics = computeFactoryAnalytics(localPayload);
                analytics.factoryName = u.displayName || analytics.factoryName;
                analytics.liveChunkCount = splitTransactionsIntoMonthlyChunks(localPayload.liquor_transactions).length;
                analytics.chunkSchema = 'monthly-v1';
                analytics.estStorageKB = Math.round(((localPayload.liquor_transactions?.length || 0) * 1.45) + 35);
            }
            const numKeys = [
                'txCount', 'totalVol', 'totalCap', 'cap70', 'cap40', 'utilizationPct', 'util70Pct', 'util40Pct',
                'v70', 'v40', 'v40Total', 'v35', 'v30', 'v28', 'vLowOther', 'freeCap70', 'freeCap40', 'freeCapTotal',
                'shortfallTo95', 'shortfall70To95', 'shortfall40To95', 'ready70', 'aging70', 'bondedCount', 'repairCount',
                'activeTankCount', 'totalTanks', 'qcTotal', 'qcIssues', 'in30d', 'out30d', 'distill30d', 'blend30d',
                'blendOut30d', 'pendingQc24hCount',
                'filterPaperRateLatest', 'filterPaperRateAvg', 'filterPaperStockTotal',
                'filterPaperLowStockCount', 'filterPaperPreventiveDueCount', 'filterPaperCostPerLiter'
            ];
            numKeys.forEach(k => { analytics[k] = Number(analytics[k]) || 0; });
            if (analytics.qcPassRate === undefined || analytics.qcPassRate === null) {
                analytics.qcPassRate = analytics.qcTotal > 0 ? Number((((analytics.qcTotal - analytics.qcIssues) / analytics.qcTotal) * 100).toFixed(1)) : 100;
            } else {
                analytics.qcPassRate = Number(analytics.qcPassRate) || 0;
            }
            if (!analytics.utilizationPct && analytics.totalCap > 0) {
                analytics.utilizationPct = Number(((analytics.totalVol / analytics.totalCap) * 100).toFixed(1));
            }
            analytics.prod30d = Number(analytics.prod30d !== undefined ? analytics.prod30d : analytics.in30d) || 0;
            analytics.prodTotal = Number(analytics.prodTotal !== undefined ? analytics.prodTotal : analytics.prod30d) || 0;
            analytics.pack30d = Number(analytics.pack30d !== undefined ? analytics.pack30d : analytics.out30d) || 0;
            analytics.packTotal = Number(analytics.packTotal !== undefined ? analytics.packTotal : analytics.pack30d) || 0;
            results.push({ user: u, analytics, insight: null });
        }

        // Cross-factory Top-N Production & Bottling ranking (exclude zero/empty factories from rank denominator)
        const activeResults = results.filter(hasFactoryData);
        const totalProd30Net = activeResults.reduce((s, r) => s + (r.analytics.prod30d || 0), 0);
        const totalPack30Net = activeResults.reduce((s, r) => s + (r.analytics.pack30d || 0), 0);
        const byProd30 = [...activeResults].sort((a, b) => (b.analytics.prod30d - a.analytics.prod30d) || (b.analytics.prodTotal - a.analytics.prodTotal));
        const byPack30 = [...activeResults].sort((a, b) => (b.analytics.pack30d - a.analytics.pack30d) || (b.analytics.packTotal - a.analytics.packTotal));
        const byProdAll = [...activeResults].sort((a, b) => b.analytics.prodTotal - a.analytics.prodTotal);
        const byPackAll = [...activeResults].sort((a, b) => b.analytics.packTotal - a.analytics.packTotal);

        results.forEach(r => {
            const uname = r.analytics.username;
            const pR30 = byProd30.findIndex(x => x.analytics.username === uname);
            const kR30 = byPack30.findIndex(x => x.analytics.username === uname);
            const pRAll = byProdAll.findIndex(x => x.analytics.username === uname);
            const kRAll = byPackAll.findIndex(x => x.analytics.username === uname);
            const rankCtx = {
                totalFactories: activeResults.length,
                prodRank30d: pR30 >= 0 ? pR30 + 1 : null,
                packRank30d: kR30 >= 0 ? kR30 + 1 : null,
                prodRankAll: pRAll >= 0 ? pRAll + 1 : null,
                packRankAll: kRAll >= 0 ? kRAll + 1 : null,
                prodSharePct: totalProd30Net > 0 ? (r.analytics.prod30d / totalProd30Net) * 100 : 0,
                packSharePct: totalPack30Net > 0 ? (r.analytics.pack30d / totalPack30Net) * 100 : 0
            };
            r.rank = rankCtx;
            r.insight = isPrimaryAdminSession(curSession) ? generateFactoryRecommendations(r.analytics, rankCtx) : null;
        });
        adminCompareCacheRows = results;
        adminCompareCacheAt = Date.now();
        if (isPrimaryAdminSession(curSession)) {
            getQuotaReport(results);
        }
        return results;
    }

    // Exported helper so dashboard.html togglePowerUser replaces hardcoded 'superadmin' ([HIGH-02])
    async function verifyCurrentOrAdminPassword(inputPassword) {
        if (!inputPassword) return false;
        const session = getSession();
        if (isReadOnlySession(session)) return false;
        const reg = getLocalUsersRegistry();
        const candidates = [];
        if (session && reg[session.username]) candidates.push(reg[session.username]);
        if (reg['admin']) candidates.push(reg['admin']);
        for (const u of candidates) {
            if (hashPasswordWithSalt(inputPassword, u.salt) === u.passwordHash) return true;
        }
        if (fbDb && fbAuth?.currentUser) {
            try {
                const aSnap = await fbDb.collection('users').doc('admin').get();
                if (aSnap.exists) {
                    const d = aSnap.data();
                    if (hashPasswordWithSalt(inputPassword, d.salt) === d.passwordHash) return true;
                }
            } catch (e) { }
        }
        return false;
    }

    window.StockMSAuth = {
        getSession,
        getActiveFactoryId,
        getTabId: () => STOCKMS_TAB_ID,
        getEnvMode: () => STOCKMS_ENV_MODE,
        isStaging: () => IS_STAGING,
        isAdmin: () => isAdminSession(),
        isPrimaryAdmin: () => isPrimaryAdminSession(),
        isManager: () => isManagerSession(),
        isReadOnly: () => isReadOnlySession(),
        canViewAllFactories: () => canViewAllFactories(),
        getGroupConfig: () => ({
            groupId: GROUP_ID,
            groupName: GROUP_NAME,
            shortName: GROUP_SHORT_NAME,
            defaultFactoryId: DEFAULT_FACTORY_ID,
            expectedFactories: GROUP_EXPECTED_FACTORIES,
            archiveKeepMonths: DEFAULT_ARCHIVE_KEEP_MONTHS,
            storageNamespace: STORAGE_NS_RAW,
            broadcastChannelName: BROADCAST_CHANNEL_NAME,
            sessionStorageKey: SESSION_STORAGE_KEY
        }),
        getBroadcastChannelName: () => BROADCAST_CHANNEL_NAME,
        getSessionStorageKey: () => SESSION_STORAGE_KEY,
        getSyncPulseKey: () => SYNC_PULSE_KEY,
        getTenantPrefix: () => TENANT_PREFIX,
        getLocalAuditLogsKey: () => LOCAL_AUDIT_LOGS_KEY,
        getLocalSnapshotsKey: () => LOCAL_SNAPSHOTS_KEY,
        sanitizeError: sanitizeCloudErrorMessage,
        getUsersRegistry: () => (isAdminSession() ? getLocalUsersRegistry() : {}),
        loadAllUsersList,
        loadAccessibleFactoriesList,
        login: performLogin,
        logout: performLogout,
        changeOwnPassword,
        adminCreateOrResetUser,
        adminUpdateExistingUser,
        verifyCurrentOrAdminPassword,
        switchAdminFactory: async function (targetFactoryId) {
            const s = getSession();
            if (!canViewAllFactories(s)) return;
            const currentId = tabActiveFactoryId;
            if (!isReadOnlySession(s)) {
                let ownerMatches = false;
                try { ownerMatches = !!(currentId && localStorage.getItem(WORKING_OWNER_KEY) === currentId); } catch (e) { }
                const hasPendingChanges = Boolean(cloudSyncTimer || (currentId && pendingDiffBeforeMap[currentId]));
                if (currentId && currentId !== targetFactoryId && ownerMatches) {
                    await flushPendingWorkspaceDiff(currentId);
                }
                if (cloudSyncTimer) {
                    clearTimeout(cloudSyncTimer);
                    cloudSyncTimer = null;
                }
                if (currentId && currentId !== targetFactoryId && ownerMatches && hasPendingChanges) {
                    const curSnap = readWorkingPayload(currentId);
                    if (curSnap.initialized) await saveFactoryToCloudNow(currentId, curSnap);
                }
            } else if (cloudSyncTimer) {
                clearTimeout(cloudSyncTimer);
                cloudSyncTimer = null;
            }
            tabActiveFactoryId = null;
            sessionStorage.removeItem('qc_power_user');
            if (typeof window.lockQCPowerUser === 'function') {
                try { window.lockQCPowerUser(true); } catch (e) { }
            }
            s.activeFactory = targetFactoryId;
            localStorage.setItem(ADMIN_LAST_FACTORY_KEY, targetFactoryId);
            saveSession(s, !!localStorage.getItem(SESSION_STORAGE_KEY));
            await activateWorkspace(targetFactoryId);
            try {
                globalBcChannel?.postMessage({
                    type: 'FACTORY_SWITCHED',
                    factoryId: targetFactoryId,
                    envMode: STOCKMS_ENV_MODE,
                    senderId: STOCKMS_TAB_ID
                });
            } catch (e) { }
            if (typeof Swal !== 'undefined') {
                Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: `สลับมุมมองเป็นโรงงาน ${targetFactoryId}`, showConfirmButton: false, timer: 2000 });
            }
        }
    };

    window.StockMSStorage = {
        syncNow: (explicitPayload) => isReadOnlySession() ? Promise.resolve(false) : saveFactoryToCloudNow(getActiveFactoryId(), explicitPayload),
        scheduleCloudSync,
        computeFactoryAnalytics,
        loadAllFactoriesComparison,
        getAuditLogs: () => readLocalAuditLogs(),
        getWorkingMemoryPayload: (factoryId) => memoryTenantPayloads[factoryId || getActiveFactoryId()] || null,
        readActivePayload: () => {
            const fId = getActiveFactoryId();
            return fId ? readWorkingPayload(fId) : null;
        },
        commitActivePayload: async (explicitPayload, opts = {}) => {
            if (isReadOnlySession()) {
                notifyReadOnlyBlocked();
                return false;
            }
            const fId = opts.factoryId || getActiveFactoryId();
            if (!fId || !explicitPayload) return false;
            const beforeSnap = clonePayloadSnapshot(readTenantLocalPayload(fId));
            const nextPayload = clonePayloadSnapshot({
                ...explicitPayload,
                username: fId,
                factoryName: explicitPayload.factoryName || getLocalUsersRegistry()[fId]?.displayName || fId,
                initialized: true,
                updatedAt: new Date().toISOString(),
                ...(!IS_STAGING ? { _dirtyOffline: true } : {})
            });
            // Await local IDB write & broadcast IMMEDIATELY so open index.html/dashboard.html tabs update in <50ms!
            await writeTenantLocalPayload(fId, nextPayload);
            applyPayloadToWorkingLocalStorage(nextPayload, fId);
            broadcastCrossTabSync(fId, nextPayload.updatedAt);
            if (opts.localOnly) {
                refreshMobileShellData();
                refreshQcPendingReminders();
                return true;
            }
            const ok = await saveFactoryToCloudNow(fId, nextPayload, { baseBeforeEdit: beforeSnap });
            if (ok && !opts.skipAudit && beforeSnap) {
                // Non-blocking background audit log (1-write delta) ONLY when cloud commit succeeded
                recordWorkspaceChangeLog(fId, beforeSnap, nextPayload, opts).catch(() => { });
            }
            refreshMobileShellData();
            refreshQcPendingReminders();
            return ok;
        },
        syncFromIndexedDB: (factoryId) => handleExternalWorkspaceSync(factoryId || getActiveFactoryId()),
        resetStagingFactory: async (explicitFactoryId) => {
            if (!IS_STAGING || isReadOnlySession()) return false;
            const fId = explicitFactoryId || tabActiveFactoryId || getActiveFactoryId();
            if (!fId) return false;
            const seeded = getStagingSeedFactoryPayload(fId);
            if (!seeded) return false;
            if (cloudSyncTimer) { clearTimeout(cloudSyncTimer); cloudSyncTimer = null; }
            delete pendingDiffBeforeMap[fId];
            await idbDelete('tenants', fId).catch(() => { });
            writeTenantLocalPayload(fId, seeded);
            if (fId === (tabActiveFactoryId || getActiveFactoryId())) {
                applyPayloadToWorkingLocalStorage(seeded, fId);
                tabActiveFactoryId = fId;
                triggerHostPageReload();
                refreshMobileShellData();
            }
            broadcastCrossTabSync(fId, seeded.updatedAt);
            return true;
        },
        resetAllStagingFactories: async () => {
            if (!IS_STAGING || isReadOnlySession()) return false;
            const seedFactories = window.__STOCKMS_STAGING_SEED__?.factories || {};
            const activeId = tabActiveFactoryId || getActiveFactoryId();
            for (const fId of Object.keys(seedFactories)) {
                const seeded = getStagingSeedFactoryPayload(fId);
                if (!seeded) continue;
                await idbDelete('tenants', fId).catch(() => { });
                writeTenantLocalPayload(fId, seeded);
                if (fId === activeId) {
                    applyPayloadToWorkingLocalStorage(seeded, fId);
                }
                broadcastCrossTabSync(fId, seeded.updatedAt);
            }
            if (activeId) {
                tabActiveFactoryId = activeId;
                triggerHostPageReload();
                refreshMobileShellData();
            }
            return true;
        },
        saveMemoryAndIDB: (explicitPayload, explicitFactoryId) => {
            if (isReadOnlySession()) return false;
            const fId = explicitFactoryId || getActiveFactoryId();
            if (!fId || !explicitPayload) return false;
            const snap = clonePayloadSnapshot({
                username: fId,
                factoryName: getLocalUsersRegistry()[fId]?.displayName || fId,
                initialized: true,
                updatedAt: new Date().toISOString(),
                ...explicitPayload
            });
            if (snap) {
                writeTenantLocalPayload(fId, snap).then(() => {
                    broadcastCrossTabSync(fId, snap.updatedAt);
                });
            }
            return !!snap;
        },
        getLastCloudError: () => lastCloudSaveError,
        splitTransactionsIntoSafeChunks
    };

    // =========================================================================
    // 9B. UNIFIED FULL-FACTORY BACKUP & IMPORT (index.html + Frontend.html in 1 file)
    // =========================================================================
    function buildUnifiedBackupPayload(opts = {}) {
        const session = getSession();
        const fId = opts.factoryId || tabActiveFactoryId || getActiveFactoryId() || 'stockms';
        const payload = opts.explicitPayload ? clonePayloadSnapshot(opts.explicitPayload) : readWorkingPayload(fId);
        const reg = getLocalUsersRegistry();
        const factoryName = payload.factoryName || reg[fId]?.displayName || fId;
        const cleanPlan = compactPlanningForCloud(
            (payload.planning_data && typeof payload.planning_data === 'object')
                ? payload.planning_data
                : { highSupply: 0, highUsage: 0, deg40Usage: 0, deg35Usage: 0, deg30Usage: 0, deg28Usage: 0 }
        );
        delete cleanPlan.filterPaper;
        delete cleanPlan.degreeGroups;

        const feMeta = (cleanPlan.frontendMeta && typeof cleanPlan.frontendMeta === 'object')
            ? cleanPlan.frontendMeta
            : {};
        cleanPlan.frontendMeta = feMeta;

        const normalizedFp = normalizeFilterPaperData(payload.filter_paper_data);
        const normalizedDeg = normalizeDegreeGroups(payload.custom_degree_groups);
        const txs = Array.isArray(payload.liquor_transactions) ? payload.liquor_transactions : [];
        const tanks = ensureReferencedTanksInList(
            Array.isArray(payload.custom_tanks) && payload.custom_tanks.length ? payload.custom_tanks : UNIFIED_DEFAULT_TANKS,
            txs
        );
        const buildings = (payload.custom_buildings && typeof payload.custom_buildings === 'object')
            ? payload.custom_buildings
            : JSON.parse(JSON.stringify(UNIFIED_DEFAULT_BUILDINGS));

        // Single canonical compact schema — IDENTICAL keys & size from BOTH index.html and Frontend.html (zero duplicate copies!)
        return {
            schemaVersion: 'stockms-unified-v2',
            app: 'StockMS Unified Factory Backup (index.html + Frontend.html)',
            envMode: STOCKMS_ENV_MODE,
            factoryId: fId,
            factoryName,
            exportedAt: new Date().toISOString(),
            exportedBy: session ? `${session.displayName || session.username} (${session.username})` : fId,
            exportedFrom: opts.sourceApp || (isFrontendPage() ? 'Frontend.html' : 'index.html'),
            transactions: txs,
            tankConfig: payload.tank_config || {},
            activeTanks: payload.active_tanks || { high: null, deg40: null, nextHigh: null, next40: null },
            planningData: cleanPlan,
            customTanks: tanks,
            customBuildings: buildings,
            customDegreeGroups: normalizedDeg,
            globalSettings: payload.global_settings || { cap40: 1568000, cap35: 1568000, cap30: 1568000, cap28: 1568000, cap70: 0 },
            tankSettingsHistory: Array.isArray(payload.tank_settings_history) ? payload.tank_settings_history : [],
            customQCLimits: payload.custom_qc_limits || {},
            filterPaperData: normalizedFp,
            frontendState: {
                activeDate: opts.frontendState?.activeDate || feMeta.activeDate || null,
                daysCount: Object.keys(feMeta.days || feMeta.daysMeta || {}).length
            }
        };
    }

    function exportUnifiedBackup(opts = {}) {
        if (!getSession()) return null;
        const backupObj = buildUnifiedBackupPayload(opts);
        const now = new Date();
        const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
        const fileName = `StockMS_FullBackup_${backupObj.factoryId}_${stamp}.json`;
        const jsonStr = JSON.stringify(backupObj);
        const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        a.rel = 'noopener';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
            try { document.body.removeChild(a); } catch (e) { }
            try { URL.revokeObjectURL(url); } catch (e) { }
        }, 10000);
        return { fileName, backupObj, sizeBytes: blob.size };
    }

    async function importUnifiedBackup(rawParsed, opts = {}) {
        const session = getSession();
        if (!session) throw new Error('กรุณาเข้าสู่ระบบก่อนนำเข้าไฟล์สำรอง');
        if (session.role !== 'admin') {
            throw new Error('สิทธิ์เฉพาะ Admin เท่านั้นสำหรับการนำเข้าข้อมูล (Import)');
        }
        const activeFactory = tabActiveFactoryId || getActiveFactoryId();
        if (!activeFactory) throw new Error('ไม่พบรหัสโรงงานที่กำลังใช้งาน');
        if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
            throw new Error('ไฟล์ไม่ใช่รูปแบบ JSON ที่ถูกต้อง');
        }

        const isUnified = rawParsed.schemaVersion === 'stockms-unified-v2';
        const indexDomainKeys = ['transactions', 'liquor_transactions', 'customTanks', 'custom_tanks', 'customBuildings', 'custom_buildings', 'tankConfig', 'tank_config', 'planningData', 'planning_data', 'filterPaperData', 'filter_paper_data', 'customDegreeGroups', 'custom_degree_groups', 'customQCLimits', 'custom_qc_limits'];
        const hasIndexPayload = indexDomainKeys.some(k => Object.prototype.hasOwnProperty.call(rawParsed, k));
        const legacyFeState = rawParsed?.data?.state || rawParsed?.state || (rawParsed?.days && rawParsed?.openingBalances ? rawParsed : null);
        const isLegacyFrontendOnly = !hasIndexPayload && Boolean(legacyFeState && typeof legacyFeState === 'object' && legacyFeState.days && typeof legacyFeState.days === 'object');

        if (!hasIndexPayload && !isLegacyFrontendOnly) {
            throw new Error('ไม่พบโครงสร้างข้อมูล StockMS (index.html หรือ Frontend.html) ในไฟล์สำรองนี้');
        }

        const currentPayload = readWorkingPayload(activeFactory);
        let nextPayload = null;
        let summaryInfo = {};

        if (hasIndexPayload) {
            const rawPlan = rawParsed.planningData || rawParsed.planning_data || {};
            const cleanPlan = (rawPlan && typeof rawPlan === 'object') ? JSON.parse(JSON.stringify(rawPlan)) : {};
            const importedDeg = rawParsed.customDegreeGroups || rawParsed.custom_degree_groups || cleanPlan.degreeGroups;
            const importedFp = rawParsed.filterPaperData || rawParsed.filter_paper_data || cleanPlan.filterPaper;
            delete cleanPlan.degreeGroups;
            delete cleanPlan.filterPaper;

            const explicitFeMeta = rawParsed.frontendState?.frontendMeta || rawParsed.frontendMeta || cleanPlan.frontendMeta || null;
            if (explicitFeMeta && typeof explicitFeMeta === 'object') {
                cleanPlan.frontendMeta = JSON.parse(JSON.stringify(explicitFeMeta));
                if (rawParsed.frontendState?.activeDate && !cleanPlan.frontendMeta.activeDate) {
                    cleanPlan.frontendMeta.activeDate = rawParsed.frontendState.activeDate;
                }
            }

            const rawBuildings = rawParsed.customBuildings || rawParsed.custom_buildings;
            const buildings = (rawBuildings && typeof rawBuildings === 'object' && !Array.isArray(rawBuildings))
                ? JSON.parse(JSON.stringify(rawBuildings))
                : JSON.parse(JSON.stringify(UNIFIED_DEFAULT_BUILDINGS));

            const rawTx = rawParsed.transactions || rawParsed.liquor_transactions;
            const txs = Array.isArray(rawTx) ? JSON.parse(JSON.stringify(rawTx)) : [];

            let tanks = Array.isArray(rawParsed.customTanks || rawParsed.custom_tanks)
                ? JSON.parse(JSON.stringify(rawParsed.customTanks || rawParsed.custom_tanks))
                : JSON.parse(JSON.stringify(UNIFIED_DEFAULT_TANKS));
            const legacyMap = { B_70_Large: 'Building_High', B_70: 'Building_110', B_40: 'Building_111' };
            const firstBldg = Object.keys(buildings)[0] || 'Building_High';
            tanks.forEach(tank => {
                const tIdStr = String(tank.id || '');
                if (legacyMap[tank.b] && buildings[legacyMap[tank.b]]) tank.b = legacyMap[tank.b];
                else if (!buildings[tank.b]) {
                    if (tIdStr.includes('111') && buildings.Building_111) tank.b = 'Building_111';
                    else if (tIdStr.includes('110') && buildings.Building_110) tank.b = 'Building_110';
                    else tank.b = buildings.Building_High ? 'Building_High' : firstBldg;
                }
            });
            tanks = ensureReferencedTanksInList(tanks, txs);

            const degGroups = (Array.isArray(importedDeg) && importedDeg.length > 0)
                ? normalizeDegreeGroups(importedDeg)
                : normalizeDegreeGroups(DEFAULT_DEGREE_GROUPS);
            const fpData = (importedFp && typeof importedFp === 'object')
                ? normalizeFilterPaperData(importedFp)
                : getDefaultFilterPaperData();

            const cleanImportTxs = dedupeTransactionsById(txs);
            const cleanImportTanks = ensureReferencedTanksInList(tanks, cleanImportTxs);
            nextPayload = {
                username: activeFactory,
                factoryName: currentPayload.factoryName || getLocalUsersRegistry()[activeFactory]?.displayName || activeFactory,
                initialized: true,
                updatedAt: new Date().toISOString(),
                liquor_transactions: cleanImportTxs,
                tank_config: (rawParsed.tankConfig || rawParsed.tank_config) && typeof (rawParsed.tankConfig || rawParsed.tank_config) === 'object'
                    ? JSON.parse(JSON.stringify(rawParsed.tankConfig || rawParsed.tank_config))
                    : {},
                active_tanks: (rawParsed.activeTanks || rawParsed.active_tanks) && typeof (rawParsed.activeTanks || rawParsed.active_tanks) === 'object'
                    ? { high: null, deg40: null, nextHigh: null, next40: null, ...(rawParsed.activeTanks || rawParsed.active_tanks) }
                    : { high: null, deg40: null, nextHigh: null, next40: null },
                planning_data: {
                    highSupply: 0, highUsage: 0, deg40Usage: 0, deg35Usage: 0, deg30Usage: 0, deg28Usage: 0, usageByDegree: {}, supplyByDegree: {},
                    ...cleanPlan
                },
                custom_tanks: cleanImportTanks,
                custom_buildings: buildings,
                custom_degree_groups: degGroups,
                global_settings: (rawParsed.globalSettings || rawParsed.global_settings) && typeof (rawParsed.globalSettings || rawParsed.global_settings) === 'object'
                    ? JSON.parse(JSON.stringify(rawParsed.globalSettings || rawParsed.global_settings))
                    : { cap40: 1568000, cap35: 1568000, cap30: 1568000, cap28: 1568000, cap70: 0 },
                tank_settings_history: Array.isArray(rawParsed.tankSettingsHistory || rawParsed.tank_settings_history)
                    ? JSON.parse(JSON.stringify(rawParsed.tankSettingsHistory || rawParsed.tank_settings_history))
                    : [],
                custom_qc_limits: (rawParsed.customQCLimits || rawParsed.custom_qc_limits) && typeof (rawParsed.customQCLimits || rawParsed.custom_qc_limits) === 'object'
                    ? JSON.parse(JSON.stringify(rawParsed.customQCLimits || rawParsed.custom_qc_limits))
                    : {},
                filter_paper_data: fpData
            };
            summaryInfo = {
                formatLabel: isUnified ? 'Unified Full Backup (index.html + Frontend.html)' : 'StockMS Backup (index.html)',
                sourceFactoryId: rawParsed.factoryId || '-',
                txCount: cleanImportTxs.length,
                tankCount: cleanImportTanks.length,
                buildingCount: Object.keys(buildings).length,
                degreeCount: degGroups.length,
                fpItemCount: fpData.items.length,
                feDaysCount: Object.keys(cleanPlan.frontendMeta?.days || cleanPlan.frontendMeta?.daysMeta || {}).length
            };
        } else {
            // Legacy Frontend.html-only backup: convert via StockMSBridge if available, or preserve frontendMeta
            if (typeof window.StockMSBridge?.convertLegacyFrontendBackupToPayload === 'function') {
                nextPayload = window.StockMSBridge.convertLegacyFrontendBackupToPayload(legacyFeState, currentPayload);
            } else {
                throw new Error('ไฟล์นี้เป็น Backup รูปแบบเก่าของ Frontend.html กรุณานำเข้าจากหน้า Frontend.html');
            }
            summaryInfo = {
                formatLabel: 'Legacy Frontend.html Backup (แปลงเชื่อมโยงครบ 2 ระบบ)',
                sourceFactoryId: rawParsed.factoryId || activeFactory,
                txCount: (nextPayload.liquor_transactions || []).length,
                tankCount: (nextPayload.custom_tanks || []).length,
                buildingCount: Object.keys(nextPayload.custom_buildings || {}).length,
                degreeCount: (nextPayload.custom_degree_groups || []).length,
                fpItemCount: (nextPayload.filter_paper_data?.items || []).length,
                feDaysCount: Object.keys(legacyFeState.days || {}).length
            };
        }

        if (!opts.skipConfirm && typeof Swal !== 'undefined') {
            const factoryMismatch = rawParsed.factoryId && rawParsed.factoryId !== activeFactory;
            const confirmRes = await Swal.fire({
                title: `ยืนยันนำเข้าไฟล์ Backup เข้าโรงงาน ${activeFactory}?`,
                icon: factoryMismatch ? 'warning' : 'question',
                html: `
                    <div class="text-left text-xs space-y-1.5 bg-slate-50 p-3.5 rounded-xl border border-slate-200">
                        <div><b>ไฟล์:</b> ${escapeHtml(opts.fileName || '-')}</div>
                        <div><b>รูปแบบ:</b> ${escapeHtml(summaryInfo.formatLabel)}</div>
                        <div><b>วันที่สำรอง:</b> ${escapeHtml(rawParsed.exportedAt ? new Date(rawParsed.exportedAt).toLocaleString('th-TH') : '-')} ${rawParsed.exportedBy ? `(${escapeHtml(rawParsed.exportedBy)})` : ''}</div>
                        <div><b>รายการรับ-จ่าย (index.html):</b> <b>${summaryInfo.txCount.toLocaleString()}</b> รายการ · <b>ถัง:</b> ${summaryInfo.tankCount} ถัง · <b>อาคาร:</b> ${summaryInfo.buildingCount} · <b>กลุ่มดีกรี:</b> ${summaryInfo.degreeCount}</div>
                        <div><b>กระดาษกรอง:</b> ${summaryInfo.fpItemCount} รุ่น · <b>ข้อมูลเสริมหน้างาน (Frontend):</b> ${summaryInfo.feDaysCount} วัน</div>
                        ${factoryMismatch ? `<div class="p-2 rounded-lg bg-amber-100 text-amber-900 font-bold">⚠️ ไฟล์นี้สำรองมาจากโรงงาน "${escapeHtml(rawParsed.factoryId)}" แต่คุณกำลังจะนำเข้าทับโรงงาน "${escapeHtml(activeFactory)}"</div>` : ''}
                        <div class="text-rose-700 font-bold pt-1">ข้อมูลทั้ง index.html, Frontend.html และ Dashboard ของโรงงาน ${escapeHtml(activeFactory)} จะถูกแทนที่และซิงค์ทันที</div>
                    </div>
                `,
                showCancelButton: true,
                confirmButtonText: 'ยืนยัน Import ทั้งระบบ',
                cancelButtonText: 'ยกเลิก',
                confirmButtonColor: '#4f46e5'
            });
            if (!confirmRes.isConfirmed) return { cancelled: true };
        }

        delete lastWrittenChunkHashesByFactory[activeFactory];
        delete lastWrittenChunkManifestByFactory[activeFactory];
        adminCompareCacheRows = null;
        const ok = await window.StockMSStorage.commitActivePayload(nextPayload, { factoryId: activeFactory });
        triggerHostPageReload();
        refreshFilterPaperBadges();
        return { ok, cancelled: false, summaryInfo, payload: nextPayload };
    }

    window.StockMSBackup = {
        buildUnifiedBackupPayload,
        exportUnifiedBackup,
        importUnifiedBackup
    };

    window.StockMSQuota = {
        getReport: (rows) => isPrimaryAdminSession() ? getQuotaReport(rows) : null,
        trackOp: trackQuotaOp,
        reset: () => { if (isPrimaryAdminSession()) resetQuotaCounters(); },
        isGuardActive: () => isPrimaryAdminSession() ? isQuotaGuardActive() : false,
        get limits() { return isPrimaryAdminSession() ? { ...SPARK_FREE_LIMITS } : null; }
    };

    // =========================================================================
    // 10. UI INJECTION: LOGIN, FIRST-TIME SETUP, PASSWORD, ADMIN & KOSMATE SHELL
    // =========================================================================
    function injectGlobalUI() {
        if (document.getElementById('stockmsInjectedRoot')) return;

        const root = document.createElement('div');
        root.id = 'stockmsInjectedRoot';
        root.innerHTML = `
<!-- 1. THAIBEV PRE-LOGIN WELCOME PORTAL & LOGIN OVERLAY -->
<div id="authLoginOverlay" class="hidden">
    <div class="stockms-login-bg-decor" aria-hidden="true">
        <span class="orb orb-1"></span>
        <span class="orb orb-2"></span>
        <span class="orb orb-3"></span>
    </div>
    <div class="kosmate-login-card">
        <div class="flex justify-between items-center mb-2">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-[10px] font-extrabold text-emerald-800 tracking-wide">
                <span class="w-1.5 h-1.5 rounded-full bg-emerald-600"></span> THAIBEV SPIRIT GROUP • ${escapeHtml(GROUP_NAME)}
            </span>
            <button type="button" onclick="toggleAppFullscreen()" class="kosmate-icon-btn" title="ขยายเต็มหน้าจอ">
                <i class="fas fa-expand stockms-fs-icon"></i>
            </button>
        </div>

        <!-- Stage 1: Welcome Screen Before Login Form -->
        <div id="stockmsWelcomeStage" class="thaibev-welcome-stage">
            <div class="thaibev-crest-card mb-4 text-center">
                <div class="mx-auto w-20 h-20 rounded-2xl bg-white/10 border border-amber-300/40 flex items-center justify-center mb-3 shadow-inner">
                    <svg viewBox="0 0 80 80" class="w-16 h-16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-label="ThaiBev Heritage Emblem">
                        <defs>
                            <linearGradient id="tbGold" x1="12" y1="8" x2="68" y2="72" gradientUnits="userSpaceOnUse">
                                <stop offset="0%" stop-color="#fef08a"/>
                                <stop offset="50%" stop-color="#f59e0b"/>
                                <stop offset="100%" stop-color="#d97706"/>
                            </linearGradient>
                            <linearGradient id="tbJade" x1="40" y1="10" x2="40" y2="70" gradientUnits="userSpaceOnUse">
                                <stop offset="0%" stop-color="#10b981"/>
                                <stop offset="100%" stop-color="#047857"/>
                            </linearGradient>
                        </defs>
                        <circle cx="40" cy="40" r="35" stroke="url(#tbGold)" stroke-width="2" fill="rgba(2,44,34,0.45)"/>
                        <circle cx="40" cy="40" r="29" stroke="rgba(254,240,138,0.28)" stroke-width="1" stroke-dasharray="3 3"/>
                        <!-- Stylized Thai Spire / Crest -->
                        <path d="M40 11C43 18.5 46 23.5 46 29.5C46 33.5 43.5 36.8 40 38.2C36.5 36.8 34 33.5 34 29.5C34 23.5 37 18.5 40 11Z" fill="url(#tbGold)"/>
                        <path d="M23 34.5C29 29.5 35 31.5 40 38.2C33 40.2 27 39.2 23 34.5Z" fill="url(#tbGold)" opacity="0.92"/>
                        <path d="M57 34.5C51 29.5 45 31.5 40 38.2C47 40.2 53 39.2 57 34.5Z" fill="url(#tbGold)" opacity="0.92"/>
                        <path d="M26 45.5C32 42 48 42 54 45.5L50.5 55H29.5L26 45.5Z" fill="url(#tbJade)" stroke="url(#tbGold)" stroke-width="1.6"/>
                        <text x="40" y="65.5" text-anchor="middle" fill="#fef3c7" font-size="7.2" font-weight="900" font-family="sans-serif" letter-spacing="1.1">THAIBEV</text>
                    </svg>
                </div>
                <div class="text-[10px] font-bold tracking-[0.2em] uppercase text-amber-200/90">Thai Beverage Public Company Limited</div>
                <h1 class="text-2xl font-black tracking-tight mt-0.5"><span class="thaibev-gold-text">ThaiBev</span> StockMS</h1>
                <p class="text-[11px] text-amber-200 font-extrabold mt-0.5">${escapeHtml(GROUP_NAME)}</p>
                <p class="text-[11px] text-emerald-100/90 font-semibold mt-1">ระบบควบคุมคลังสุราและการปรุงระดับองค์กร (Blending Operations)</p>
            </div>

            <button type="button" id="btnEnterLoginForm" class="kosmate-primary-btn" style="background: linear-gradient(135deg, #065f46 0%, #047857 100%); box-shadow: 0 12px 26px -6px rgba(4, 120, 87, 0.48);">
                <i class="fas fa-arrow-right-to-bracket"></i>
                <span>เข้าสู่ระบบจัดการคลังสุรา (Sign In)</span>
            </button>
        </div>

        <!-- Stage 2: Login Credentials Form -->
        <div id="stockmsLoginFormStage" class="thaibev-login-stage">
            <div class="flex items-center justify-between mb-3">
                <button type="button" id="btnBackToWelcome" class="text-xs font-extrabold text-emerald-700 hover:text-emerald-900 flex items-center gap-1">
                    <i class="fas fa-arrow-left"></i> กลับหน้าต้อนรับ
                </button>
                <span class="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Credential Login</span>
            </div>

            <div class="text-center mb-4">
                <div class="w-12 h-12 rounded-2xl mx-auto mb-2 bg-gradient-to-tr from-emerald-800 to-emerald-600 text-amber-200 flex items-center justify-center shadow-md border border-amber-300/40">
                    <i class="fas fa-wine-bottle text-xl"></i>
                </div>
                <h2 class="text-xl font-black text-slate-800 tracking-tight"><span class="thaibev-corp-green">ThaiBev</span> • ${escapeHtml(GROUP_NAME)}</h2>
                <p class="text-xs font-semibold text-slate-500 mt-0.5">กรอก Username และ Password เพื่อเข้าสู่คลังประจำโรงงานในเครือ</p>
            </div>

            <form id="stockmsLoginForm" class="space-y-3.5" autocomplete="on">
                <div>
                    <label class="block text-[11px] font-bold text-slate-500 uppercase mb-1">Username / ชื่อผู้ใช้งาน</label>
                    <div class="kosmate-input-wrap">
                        <i class="fas fa-user k-icon-left"></i>
                        <input type="text" id="loginUsername" required placeholder="กรอกชื่อผู้ใช้งาน (Username)" autocomplete="username">
                    </div>
                </div>

                <div>
                    <label class="block text-[11px] font-bold text-slate-500 uppercase mb-1">Password / รหัสผ่าน</label>
                    <div class="kosmate-input-wrap">
                        <i class="fas fa-lock k-icon-left"></i>
                        <input type="password" id="loginPassword" required placeholder="กรอกรหัสผ่าน" autocomplete="current-password">
                        <button type="button" id="toggleLoginPwdBtn" class="absolute right-3 text-slate-400 hover:text-blue-600 p-1 text-sm" title="แสดง/ซ่อนรหัสผ่าน">
                            <i class="fas fa-eye"></i>
                        </button>
                    </div>
                </div>

                <div class="flex items-center justify-between text-xs pt-0.5">
                    <label class="inline-flex items-center gap-2 cursor-pointer font-semibold text-slate-600">
                        <input type="checkbox" id="loginRememberMe" checked class="w-4 h-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500">
                        <span>จดจำการเข้าสู่ระบบ</span>
                    </label>
                </div>

                <div id="loginErrorBox" class="hidden text-xs font-bold text-rose-600 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2"></div>

                <button type="submit" id="loginSubmitBtn" class="kosmate-primary-btn" style="background: linear-gradient(135deg, #065f46 0%, #047857 100%); box-shadow: 0 10px 24px -6px rgba(4, 120, 87, 0.45);">
                    <i class="fas fa-sign-in-alt"></i>
                    <span>เข้าสู่ระบบ (Login)</span>
                </button>
            </form>
        </div>
    </div>
</div>

<!-- 2. FIRST-TIME FACTORY ONBOARDING MODAL -->
<div id="firstTimeSetupModal" class="stockms-modal-backdrop hidden">
    <div class="stockms-modal-card max-w-xl p-4 sm:p-7">
        <div class="flex items-center gap-3 mb-4">
            <div class="w-12 h-12 rounded-2xl bg-gradient-to-tr from-blue-600 to-indigo-600 text-white flex items-center justify-center text-xl shadow-lg">
                <i class="fas fa-industry"></i>
            </div>
            <div>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-blue-100 text-blue-700 uppercase">First-Time Factory Setup</span>
                <h3 class="text-lg sm:text-xl font-black mt-0.5" id="firstTimeTitle">ยินดีต้อนรับโรงงานใหม่</h3>
            </div>
        </div>
        <p class="text-xs sm:text-sm text-slate-600 leading-relaxed mb-5">
            บัญชีผู้ใช้งาน <b class="text-blue-600" id="firstTimeUsernameLabel">-</b> ยังไม่มีข้อมูลเริ่มต้นในระบบฐานข้อมูลกลาง
            ข้อมูลของแต่ละ Username จะถูกแยกออกจากกัน 100% ตามโรงงาน กรุณาเลือกวิธีเริ่มต้นฐานข้อมูลของคุณ:
        </p>

        <input type="file" id="firstTimeImportInput" accept=".json" class="hidden">

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3.5 mb-4">
            <button type="button" id="btnFirstTimeImport" class="hidden p-4 rounded-2xl border-2 border-blue-500/40 bg-blue-50/70 hover:bg-blue-100/70 text-left transition group cursor-pointer">
                <div class="w-10 h-10 rounded-xl bg-blue-600 text-white flex items-center justify-center text-lg mb-2.5 group-hover:scale-105 transition">
                    <i class="fas fa-file-import"></i>
                </div>
                <div class="font-extrabold text-sm text-slate-800">นำเข้าไฟล์ Backup (.json) (เฉพาะ Admin)</div>
                <p class="text-[11px] text-slate-500 mt-1">นำเข้าข้อมูลถัง ประวัติรับ-จ่าย และการตั้งค่าจากไฟล์สำรองเดิมเข้าสู่ระบบฐานข้อมูลกลางของโรงงานนี้ทันที</p>
            </button>

            <button type="button" id="btnFirstTimeFresh" class="p-4 rounded-2xl border-2 border-emerald-500/40 bg-emerald-50/70 hover:bg-emerald-100/70 dark:bg-emerald-950/40 dark:hover:bg-emerald-900/50 text-left transition group cursor-pointer">
                <div class="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center text-lg mb-2.5 group-hover:scale-105 transition">
                    <i class="fas fa-rocket"></i>
                </div>
                <div class="font-extrabold text-sm text-slate-800 dark:text-white">เริ่มต้นใช้งานใหม่ (ฐานเปล่า)</div>
                <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-1">สร้างโครงสร้างถังมาตรฐานและเริ่มบันทึกยอดยกมา/รับ-จ่ายใหม่ตั้งแต่ต้นสำหรับโรงงานนี้</p>
            </button>
        </div>

        <div class="flex justify-between items-center pt-3 border-t border-slate-200 dark:border-slate-700 text-xs">
            <span class="text-slate-400"><i class="fas fa-shield-alt mr-1"></i> แยกฐานข้อมูลอิสระต่อ 1 Username</span>
            <button type="button" onclick="stockmsLogout()" class="text-rose-600 font-bold hover:underline">ออกจากระบบ</button>
        </div>
    </div>
</div>

<!-- 3. SELF-SERVICE CHANGE PASSWORD MODAL -->
<div id="changePasswordModal" class="stockms-modal-backdrop hidden">
    <div class="stockms-modal-card max-w-md p-4 sm:p-6">
        <div class="flex justify-between items-center mb-4 pb-3 border-b border-slate-200 dark:border-slate-700">
            <div class="flex items-center gap-2.5">
                <div class="w-9 h-9 rounded-xl bg-blue-600 text-white flex items-center justify-center"><i class="fas fa-key"></i></div>
                <div>
                    <h3 class="text-base font-extrabold">เปลี่ยนรหัสผ่านผู้ใช้งาน</h3>
                    <p class="text-[11px] text-slate-500 dark:text-slate-400" id="cpUserSubtitle">-</p>
                </div>
            </div>
            <button type="button" onclick="window.StockMSUI.closeModal('changePasswordModal')" class="w-8 h-8 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-400"><i class="fas fa-times"></i></button>
        </div>
        <form id="changePasswordForm" class="space-y-3">
            <div>
                <label class="block text-xs font-bold mb-1">รหัสผ่านปัจจุบัน</label>
                <input type="password" id="cpCurrent" required class="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm outline-none focus:border-blue-500">
            </div>
            <div>
                <label class="block text-xs font-bold mb-1">รหัสผ่านใหม่ (อย่างน้อย 4 ตัวอักษร)</label>
                <input type="password" id="cpNew" required minlength="4" class="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm outline-none focus:border-blue-500">
            </div>
            <div>
                <label class="block text-xs font-bold mb-1">ยืนยันรหัสผ่านใหม่</label>
                <input type="password" id="cpConfirm" required minlength="4" class="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm outline-none focus:border-blue-500">
            </div>
            <div id="cpErrorBox" class="hidden text-xs font-bold text-rose-600 bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 rounded-xl px-3 py-2"></div>
            <div class="flex justify-end gap-2 pt-2">
                <button type="button" onclick="window.StockMSUI.closeModal('changePasswordModal')" class="px-4 py-2 rounded-xl text-xs font-bold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">ยกเลิก</button>
                <button type="submit" class="px-5 py-2 rounded-xl text-xs font-bold bg-blue-600 hover:bg-blue-700 text-white shadow">บันทึกรหัสผ่านใหม่</button>
            </div>
        </form>
    </div>
</div>

<!-- 4. ADMIN: USER MANAGEMENT MODAL -->
<div id="adminUserManagerModal" class="stockms-modal-backdrop hidden">
    <div class="stockms-modal-card max-w-4xl p-3.5 sm:p-6">
        <div class="flex justify-between items-center mb-4 pb-3 border-b border-slate-200 dark:border-slate-700">
            <div class="flex items-center gap-3">
                <div class="w-10 h-10 rounded-xl bg-indigo-600 text-white flex items-center justify-center text-lg shadow"><i class="fas fa-users-cog"></i></div>
                <div>
                    <h3 class="text-base sm:text-lg font-extrabold">จัดการผู้ใช้งานและโรงงาน (Admin User Manager)</h3>
                    <p class="text-[11px] text-slate-500 dark:text-slate-400">เพิ่มบัญชีโรงงานใหม่ กำหนด/รีเซ็ตรหัสผ่าน และดูสถานะการเริ่มต้นข้อมูล</p>
                </div>
            </div>
            <button type="button" onclick="window.StockMSUI.closeModal('adminUserManagerModal')" class="w-9 h-9 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-400"><i class="fas fa-times"></i></button>
        </div>

        <div id="adminEditModeBanner" class="hidden mb-2.5 px-3.5 py-2 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 text-xs flex flex-wrap items-center justify-between gap-2">
            <span class="font-extrabold flex items-center gap-1.5"><i class="fas fa-user-edit text-amber-600"></i> โหมดแก้ไขข้อมูลผู้ใช้เดิม: <b id="adminEditBannerTarget">-</b></span>
            <button type="button" id="adminCancelEditBtn" onclick="window.StockMSUI.cancelAdminEditUser()" class="px-2.5 py-1 rounded-lg bg-white hover:bg-amber-100 border border-amber-300 text-amber-800 font-bold text-[11px]">ยกเลิกการแก้ไข</button>
        </div>

        <form id="adminAddUserForm" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 mb-5">
            <input type="hidden" id="adminEditOriginalUsername" value="">
            <div>
                <label class="block text-[10px] font-bold uppercase text-slate-500 mb-1">Username *</label>
                <input type="text" id="adminNewUsername" required placeholder="เช่น ms.ffd หรือ ms-nkp" class="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-bold">
            </div>
            <div>
                <label class="block text-[10px] font-bold uppercase text-slate-500 mb-1">ชื่อโรงงาน / แสดงผล *</label>
                <input type="text" id="adminNewDisplayName" required placeholder="เช่น บริษัท เฟื่องฟูอนันต์ จำกัด" class="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-bold">
            </div>
            <div>
                <label class="block text-[10px] font-bold uppercase text-slate-500 mb-1" id="adminNewPasswordLabel">รหัสผ่านเริ่มต้น *</label>
                <input type="text" id="adminNewPassword" required minlength="4" placeholder="ตั้งรหัสผ่าน" class="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-bold">
            </div>
            <div>
                <label class="block text-[10px] font-bold uppercase text-slate-500 mb-1">สิทธิ์ (Role)</label>
                <select id="adminNewRole" class="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-bold">
                    <option value="factory">โรงงาน (Factory)</option>
                    <option value="manager">ผู้จัดการกลุ่ม (ดูข้อมูลอย่างเดียว)</option>
                    <option value="admin">ผู้ดูแลระบบ (Admin)</option>
                </select>
            </div>
            <div class="flex items-end">
                <button type="submit" id="adminUserFormSubmitBtn" class="w-full py-2 px-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-extrabold shadow flex items-center justify-center gap-1.5">
                    <i class="fas fa-user-plus"></i> <span>เพิ่มผู้ใช้งาน</span>
                </button>
            </div>
        </form>

        <div class="overflow-x-auto rounded-2xl border border-slate-200 dark:border-slate-700">
            <table class="w-full text-xs text-left">
                <thead class="bg-slate-100 dark:bg-slate-800 text-[11px] font-bold uppercase text-slate-600 dark:text-slate-300">
                    <tr>
                        <th class="px-3.5 py-2.5">Username</th>
                        <th class="px-3.5 py-2.5">ชื่อโรงงาน</th>
                        <th class="px-3.5 py-2.5">Role</th>
                        <th class="px-3.5 py-2.5">สถานะออนไลน์</th>
                        <th class="px-3.5 py-2.5">แก้ไขล่าสุด</th>
                        <th class="px-3.5 py-2.5 text-center">จัดการ</th>
                    </tr>
                </thead>
                <tbody id="adminUsersTableBody" class="divide-y divide-slate-100 dark:divide-slate-800"></tbody>
            </table>
        </div>
    </div>
</div>

<!-- 5. ADMIN: MULTI-FACTORY COMPARISON & EXECUTIVE RECOMMENDATIONS MODAL -->
<div id="adminCompareModal" class="stockms-modal-backdrop hidden">
    <div class="stockms-modal-card max-w-6xl p-5 sm:p-6">
        <div class="flex justify-between items-center mb-4 pb-3 border-b border-slate-200 dark:border-slate-700 flex-wrap gap-2">
            <div class="flex items-center gap-3">
                <div class="w-10 h-10 rounded-xl bg-gradient-to-tr from-blue-600 to-indigo-600 text-white flex items-center justify-center text-lg shadow"><i class="fas fa-balance-scale-right"></i></div>
                <div>
                    <h3 id="adminCompareModalTitle" class="text-base sm:text-lg font-extrabold">เปรียบเทียบข้อมูลทุกโรงงาน &amp; บทสรุปคำแนะนำผู้บริหาร</h3>
                    <p id="adminCompareModalSubtitle" class="text-[11px] text-slate-500 dark:text-slate-400">วิเคราะห์สต็อกรายดีกรี ความจุคลัง อัตราบ่มพร้อมจ่าย และคุณภาพ QC รายโรงงาน (${escapeHtml(GROUP_NAME)})</p>
                </div>
            </div>
            <div class="flex items-center gap-2">
                <button type="button" id="adminCompareQuotaBtn" onclick="window.StockMSUI.openAdminQuotaModal(true)" class="hidden px-3 py-1.5 rounded-xl bg-emerald-50 text-emerald-800 text-xs font-extrabold border border-emerald-200 items-center gap-1.5"><span class="stockms-quota-dot w-2 h-2 rounded-full bg-emerald-500"></span> โควต้าฐานข้อมูล (<span class="stockms-quota-pct-lbl">0%</span>)</button>
                <button type="button" onclick="window.StockMSUI.openAdminCompareModal(true)" class="px-3 py-1.5 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 text-xs font-bold border border-blue-200 dark:border-blue-800"><i class="fas fa-sync-alt mr-1"></i> รีเฟรชข้อมูล</button>
                <button type="button" onclick="window.StockMSUI.closeModal('adminCompareModal')" class="w-9 h-9 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-400"><i class="fas fa-times"></i></button>
            </div>
        </div>

        <div id="adminCompareQuotaBanner" class="mb-4 hidden"></div>
        <div id="adminCompareOverview" class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5 sm:gap-3 mb-4 sm:mb-5"></div>

        <div class="grid grid-cols-1 xl:grid-cols-12 gap-4 mb-5">
            <div class="xl:col-span-7 stockms-compare-table-scroll rounded-2xl border border-slate-200 dark:border-slate-700 bg-white">
                <table class="w-full text-xs text-left">
                    <thead class="bg-slate-100 dark:bg-slate-800 text-[10px] font-bold uppercase text-slate-600 dark:text-slate-300">
                        <tr>
                            <th class="px-3 py-2.5">โรงงาน / User</th>
                            <th class="px-3 py-2.5 text-right">คงคลังรวม (L)</th>
                            <th class="px-3 py-2.5 text-right">ความจุ (L)</th>
                            <th class="px-3 py-2.5 text-right">% คงโรง (≥95%)</th>
                            <th class="px-3 py-2.5 text-right text-emerald-700">70° คงคลัง</th>
                            <th class="px-3 py-2.5 text-right text-emerald-700">พื้นที่ว่าง 70° (L)</th>
                            <th class="px-3 py-2.5 text-right text-blue-700">40° คงคลัง</th>
                            <th class="px-3 py-2.5 text-right text-blue-700">พื้นที่ว่าง 40° (L)</th>
                            <th class="px-3 py-2.5 text-center">QC ผ่าน</th>
                            <th class="px-3 py-2.5 text-right text-cyan-700">กระดาษกรอง (L/แผ่น)</th>
                            <th class="px-3 py-2.5 text-center">เปิดดู</th>
                        </tr>
                    </thead>
                    <tbody id="adminCompareTableBody" class="divide-y divide-slate-100 dark:divide-slate-800"></tbody>
                </table>
            </div>
            <div class="xl:col-span-5 p-3.5 sm:p-4 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/40 min-w-0">
                <div class="text-xs font-extrabold mb-1 text-slate-700 dark:text-slate-200 flex items-center justify-between gap-2 flex-wrap">
                    <span><i class="fas fa-chart-bar text-blue-600 mr-1.5"></i> ปริมาณสุรารายโรงงาน vs ลิมิต Working Volume</span>
                    <span class="text-[10px] font-bold text-slate-600 bg-white px-2 py-0.5 rounded-full border border-slate-200">เส้นขีดบน = ลิมิตความจุใช้งาน</span>
                </div>
                <div class="h-64 sm:h-72 relative"><canvas id="adminCompareBarCanvas"></canvas></div>
            </div>
        </div>

        <!-- Top-N Production & Bottling Ranking Visualization -->
        <div class="p-3.5 sm:p-4 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white mb-5">
            <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
                <div>
                    <div class="text-xs sm:text-sm font-extrabold text-slate-800 flex items-center gap-1.5">
                        <i class="fas fa-trophy text-amber-500"></i>
                        <span>จัดอันดับ Top-N โรงงาน: ยอดผลิต (Production) &amp; ยอดบรรจุ (Bottling)</span>
                    </div>
                    <p class="text-[11px] text-slate-500">เปรียบเทียบปริมาณรับกลั่น/รับปรุง กับยอดบรรจุจ่ายออก เรียงลำดับจากมากไปน้อย</p>
                </div>
                <div class="flex flex-wrap items-center gap-1.5" id="adminTopRankControls">
                    <div class="inline-flex rounded-xl bg-slate-100 p-0.5 border border-slate-200">
                        <button type="button" data-toprank-metric="prod" onclick="window.StockMSUI.setAdminTopRankMode('prod', null)" class="px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-emerald-600 text-white">เรียงยอดผลิต</button>
                        <button type="button" data-toprank-metric="pack" onclick="window.StockMSUI.setAdminTopRankMode('pack', null)" class="px-2.5 py-1 rounded-lg text-[11px] font-bold text-slate-600">เรียงยอดบรรจุ</button>
                    </div>
                    <div class="inline-flex rounded-xl bg-slate-100 p-0.5 border border-slate-200">
                        <button type="button" data-toprank-period="30d" onclick="window.StockMSUI.setAdminTopRankMode(null, '30d')" class="px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-slate-800 text-white">30 วันล่าสุด</button>
                        <button type="button" data-toprank-period="all" onclick="window.StockMSUI.setAdminTopRankMode(null, 'all')" class="px-2.5 py-1 rounded-lg text-[11px] font-bold text-slate-600">สะสมทั้งหมด</button>
                    </div>
                </div>
            </div>
            <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
                <div class="lg:col-span-7 p-3 rounded-2xl bg-slate-50/70 border border-slate-200/80 min-w-0">
                    <div class="h-64 sm:h-72 relative"><canvas id="adminTopRankCanvas"></canvas></div>
                </div>
                <div class="lg:col-span-5 space-y-2 max-h-72 overflow-y-auto pr-1 min-w-0" id="adminTopRankList"></div>
            </div>
        </div>

        <!-- Additional Executive Visualizations (Policy / FIFO / QC Compliance & Network Degree Mix) -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 mb-5">
            <div class="lg:col-span-7 p-3.5 sm:p-4 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 min-w-0">
                <div class="text-xs font-extrabold text-slate-700 mb-1 flex items-center justify-between gap-2 flex-wrap">
                    <span><i class="fas fa-tasks text-indigo-600 mr-1.5"></i> ดัชนีความพร้อมรายโรงงาน (% คงคลัง vs % บ่ม 14 วัน vs % QC ผ่าน)</span>
                    <span class="text-[10px] font-bold text-rose-700 bg-rose-50 px-2 py-0.5 rounded-full border border-rose-200">เส้นประแดง = นโยบาย 95%</span>
                </div>
                <div class="h-60 sm:h-64 relative"><canvas id="adminPolicyMetricsCanvas"></canvas></div>
            </div>
            <div class="lg:col-span-5 p-3.5 sm:p-4 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 min-w-0 flex flex-col justify-between">
                <div class="text-xs font-extrabold text-slate-700 mb-1 flex items-center justify-between gap-2 flex-wrap">
                    <span><i class="fas fa-chart-pie text-amber-600 mr-1.5"></i> สัดส่วนพอร์ตดีกรีสุรารวมเครือข่าย</span>
                    <span class="text-[10px] font-bold text-slate-500">70° / 40° / 35° / 30° / 28°</span>
                </div>
                <div class="h-44 sm:h-48 relative"><canvas id="adminDegreeMixCanvas"></canvas></div>
                <div id="adminDegreeMixLegend" class="grid grid-cols-2 sm:grid-cols-3 gap-1.5 mt-2 text-[10px] font-bold"></div>
            </div>
        </div>

        <div id="adminInsightsSectionWrap" class="hidden">
            <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
                <span class="text-xs sm:text-sm font-extrabold text-slate-800 dark:text-slate-100 flex items-center gap-2"><i class="fas fa-lightbulb text-amber-500"></i> บทสรุปวิเคราะห์และคำแนะนำรายโรงงาน (Executive Insights แยกตามหมวดหมู่)</span>
                <span class="text-[10px] font-extrabold px-2.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">นโยบายบริษัท: สต็อกคงโรงไม่ต่ำกว่า 95%</span>
            </div>
            <div id="adminInsightCategoryTabs" class="flex flex-wrap gap-1.5 mb-3">
                <button type="button" data-insight-cat="ALL" onclick="window.StockMSUI.setAdminInsightCategory('ALL')" class="px-3 py-1.5 rounded-xl bg-slate-800 text-white text-[11px] font-extrabold">ทุกหมวด (12 ด้าน)</button>
                <button type="button" data-insight-cat="policy" onclick="window.StockMSUI.setAdminInsightCategory('policy')" class="px-3 py-1.5 rounded-xl bg-slate-100 text-slate-600 text-[11px] font-bold">นโยบายสต็อก &amp; คลัง</button>
                <button type="button" data-insight-cat="production" onclick="window.StockMSUI.setAdminInsightCategory('production')" class="px-3 py-1.5 rounded-xl bg-slate-100 text-slate-600 text-[11px] font-bold">ผลิต บรรจุ &amp; Top-N</button>
                <button type="button" data-insight-cat="quality" onclick="window.StockMSUI.setAdminInsightCategory('quality')" class="px-3 py-1.5 rounded-xl bg-slate-100 text-slate-600 text-[11px] font-bold">คุณภาพ QC &amp; บ่ม FIFO</button>
                <button type="button" data-insight-cat="fleet" onclick="window.StockMSUI.setAdminInsightCategory('fleet')" class="px-3 py-1.5 rounded-xl bg-slate-100 text-slate-600 text-[11px] font-bold">ถัง ดีกรี &amp; ความเสี่ยง</button>
            </div>
            <div id="adminFactoryInsightsGrid" class="grid grid-cols-1 lg:grid-cols-2 gap-3.5"></div>
        </div>
    </div>
</div>

<!-- 5B. ADMIN: REAL-TIME ACTIVITY LOGS & ROLLBACK MODAL -->
<div id="adminAuditLogsModal" class="stockms-modal-backdrop hidden">
    <div class="stockms-modal-card max-w-6xl p-3.5 sm:p-6">
        <div class="flex justify-between items-center mb-4 pb-3 border-b border-slate-200 flex-wrap gap-2">
            <div class="flex items-center gap-3">
                <div class="w-10 h-10 rounded-xl bg-gradient-to-tr from-rose-600 to-indigo-600 text-white flex items-center justify-center text-lg shadow"><i class="fas fa-history"></i></div>
                <div>
                    <div class="flex items-center gap-2 flex-wrap">
                        <h3 class="text-base sm:text-lg font-extrabold">บันทึกกิจกรรมผู้ใช้งานแบบ Real-Time &amp; ย้อนข้อมูลโรงงาน</h3>
                        <span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-extrabold">
                            <span class="stockms-live-dot"></span> LIVE REALTIME
                        </span>
                        <span id="adminSnapshotSyncStatusBadge" class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-blue-50 border border-blue-200 text-blue-700 text-[10px] font-extrabold">DB &amp; Snapshot พร้อม</span>
                    </div>
                    <p class="text-[11px] text-slate-500">ติดตามการใช้งานของทุก User แบบสดๆ และกดย้อนข้อมูลเฉพาะคลัง/ID ที่เลือก พร้อมล้าง Logs รายเดือน/รายปี</p>
                </div>
            </div>
            <div class="flex items-center gap-2">
                <button type="button" id="btnAdminLogsLoadMore" onclick="window.StockMSUI.loadMoreAdminLogs()" class="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold border border-slate-200"><i class="fas fa-plus mr-1"></i> โหลดเพิ่ม 50</button>
                <button type="button" onclick="window.StockMSUI.renderAdminLogsModal(true)" class="px-3 py-1.5 rounded-xl bg-blue-50 text-blue-700 text-xs font-bold border border-blue-200"><i class="fas fa-sync-alt mr-1"></i> ดึงล่าสุด (50)</button>
                <button type="button" onclick="window.StockMSUI.closeModal('adminAuditLogsModal')" class="w-9 h-9 rounded-full hover:bg-slate-100 text-slate-400"><i class="fas fa-times"></i></button>
            </div>
        </div>

        <div id="adminLogsKpiRow" class="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4"></div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5 p-3 rounded-2xl bg-slate-50 border border-slate-200 mb-3">
            <div>
                <label class="block text-[10px] font-bold uppercase text-slate-500 mb-1">กรองตาม User / โรงงาน</label>
                <select id="adminLogFilterUser" class="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-bold outline-none">
                    <option value="ALL">ทุก User / โรงงาน</option>
                </select>
            </div>
            <div>
                <label class="block text-[10px] font-bold uppercase text-slate-500 mb-1">ประเภทกิจกรรม</label>
                <select id="adminLogFilterCategory" class="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-bold outline-none">
                    <option value="ALL">ทุกประเภท</option>
                    <option value="tx">รับ-จ่าย / โอนย้าย / ปรุงสุรา</option>
                    <option value="settings">ตั้งค่าถัง / อาคาร / QC</option>
                    <option value="data">Import / เริ่มต้น / ล้างข้อมูล</option>
                    <option value="rollback">ประวัติการย้อนข้อมูล (Rollback)</option>
                    <option value="auth">เข้า-ออกระบบ / บัญชี / รหัสผ่าน</option>
                </select>
            </div>
            <div>
                <label class="block text-[10px] font-bold uppercase text-slate-500 mb-1">ค้นหารายละเอียด (ถัง / Batch / กิจกรรม)</label>
                <input type="text" id="adminLogSearchInput" placeholder="พิมพ์คำค้น..." class="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-bold outline-none">
            </div>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2.5 p-3 rounded-2xl bg-rose-50/70 border border-rose-200/80 mb-4 text-xs">
            <span class="font-extrabold text-rose-800 flex items-center gap-1.5"><i class="fas fa-broom"></i> ล้าง Logs เก่าป้องกันฐานข้อมูลเต็ม:</span>
            <div class="flex flex-wrap items-center gap-2">
                <div class="flex items-center gap-1.5">
                    <input type="month" id="adminClearLogsMonth" class="px-2.5 py-1.5 rounded-xl border border-rose-200 bg-white text-xs font-bold text-slate-700 outline-none">
                    <button type="button" id="btnClearLogsMonth" onclick="window.StockMSUI.clearAuditLogsByPeriod('month')" class="px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold shadow-sm whitespace-nowrap">ล้าง Logs รายเดือน</button>
                </div>
                <div class="stockms-nav-divider hidden sm:block" style="height: 20px;"></div>
                <div class="flex items-center gap-1.5">
                    <select id="adminClearLogsYear" class="px-2.5 py-1.5 rounded-xl border border-rose-200 bg-white text-xs font-bold text-slate-700 outline-none"></select>
                    <button type="button" id="btnClearLogsYear" onclick="window.StockMSUI.clearAuditLogsByPeriod('year')" class="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold shadow-sm whitespace-nowrap">ล้าง Logs รายปี</button>
                </div>
            </div>
        </div>

        <div class="overflow-x-auto rounded-2xl border border-slate-200 max-h-[54vh] overflow-y-auto">
            <table class="w-full text-xs text-left">
                <thead class="bg-slate-100 text-[10px] font-bold uppercase text-slate-600 sticky top-0 z-10">
                    <tr>
                        <th class="px-3 py-2.5 whitespace-nowrap">เวลา (Real-Time)</th>
                        <th class="px-3 py-2.5 whitespace-nowrap">ผู้ดำเนินการ / โรงงาน</th>
                        <th class="px-3 py-2.5 whitespace-nowrap">กิจกรรม</th>
                        <th class="px-3 py-2.5 min-w-[200px]">รายละเอียดการเปลี่ยนแปลง</th>
                        <th class="px-3 py-2.5 text-center whitespace-nowrap">Snapshot (ก่อน → หลัง)</th>
                        <th class="px-3 py-2.5 text-center whitespace-nowrap">ย้อนข้อมูล (Rollback)</th>
                    </tr>
                </thead>
                <tbody id="adminLogsTableBody" class="divide-y divide-slate-100 bg-white"></tbody>
            </table>
        </div>
    </div>
</div>

<!-- 5C. ALL-USERS ONLINE PRESENCE MODAL -->
<div id="onlineUsersModal" class="stockms-modal-backdrop hidden">
    <div class="stockms-modal-card max-w-lg p-3.5 sm:p-5">
        <div class="flex justify-between items-center mb-3.5 pb-3 border-b border-slate-200">
            <div class="flex items-center gap-2.5">
                <div class="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center shadow"><i class="fas fa-signal"></i></div>
                <div>
                    <h3 class="text-sm sm:text-base font-extrabold">ผู้ใช้งานที่กำลังออนไลน์ในระบบ</h3>
                    <p class="text-[11px] text-slate-500">อัปเดตสถานะออนไลน์อัตโนมัติ (ทุก 5 นาที)</p>
                </div>
            </div>
            <button type="button" onclick="window.StockMSUI.closeModal('onlineUsersModal')" class="w-8 h-8 rounded-full hover:bg-slate-100 text-slate-400"><i class="fas fa-times"></i></button>
        </div>
        <div id="onlineUsersModalBody" class="space-y-2 max-h-[60vh] overflow-y-auto text-xs"></div>
    </div>
</div>

<!-- 5D. 24-HOUR QC REMINDER MODAL (TANK >= 95% REPRESENTATIVE SAMPLE) -->
<div id="qcPendingReminderModal" class="stockms-modal-backdrop hidden">
    <div class="stockms-modal-card max-w-3xl p-4 sm:p-6">
        <div class="flex justify-between items-center mb-3.5 pb-3 border-b border-slate-200 gap-2">
            <div class="flex items-center gap-2.5">
                <div class="w-10 h-10 rounded-xl bg-gradient-to-tr from-amber-500 to-rose-600 text-white flex items-center justify-center text-lg shadow"><i class="fas fa-vials"></i></div>
                <div>
                    <h3 class="text-sm sm:text-base font-extrabold text-slate-800">แจ้งเตือนกรอกผลวิเคราะห์ QC ตัวแทนถัง (≥95% ครบ 24 ชม.)</h3>
                    <p class="text-[11px] text-slate-500">รายการรับปรุง/รับกลั่นที่ปริมาตรถังเกิน 95% เกิน 24 ชั่วโมงแล้ว แต่ยังไม่ได้กรอกผลตรวจจากห้อง Lab</p>
                </div>
            </div>
            <button type="button" onclick="window.StockMSUI.closeModal('qcPendingReminderModal')" class="w-8 h-8 rounded-full hover:bg-slate-100 text-slate-400 flex-shrink-0"><i class="fas fa-times"></i></button>
        </div>

        <div id="qcPendingSummaryRow" class="grid grid-cols-1 sm:grid-cols-3 gap-2.5 mb-3.5"></div>

        <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div class="flex flex-wrap gap-1.5">
                <button type="button" id="qcRemTabOverdue" onclick="window.StockMSUI.switchPendingQcTab('overdue')" class="px-3 py-1.5 rounded-xl bg-rose-600 text-white text-xs font-extrabold shadow-xs">เกิน 24 ชม. (แจ้งเตือน)</button>
                <button type="button" id="qcRemTabWaiting" onclick="window.StockMSUI.switchPendingQcTab('waiting')" class="px-3 py-1.5 rounded-xl bg-slate-100 text-slate-600 text-xs font-bold">รอผล Lab (&lt; 24 ชม.)</button>
            </div>
            <div class="flex flex-wrap gap-1.5">
                <button type="button" onclick="window.StockMSUI.setPendingQcCatFilter('ALL')" data-qcrem-cat="ALL" class="px-2.5 py-1 rounded-lg bg-slate-800 text-white text-[11px] font-bold">ทุกประเภท</button>
                <button type="button" onclick="window.StockMSUI.setPendingQcCatFilter('BLEND')" data-qcrem-cat="BLEND" class="px-2.5 py-1 rounded-lg bg-fuchsia-50 text-fuchsia-700 border border-fuchsia-200 text-[11px] font-bold">ถังปรุงสุรา</button>
                <button type="button" onclick="window.StockMSUI.setPendingQcCatFilter('HIGH_70')" data-qcrem-cat="HIGH_70" class="px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 text-[11px] font-bold">ถังเก็บบ่ม 70°</button>
            </div>
        </div>

        <div id="qcPendingListBody" class="space-y-2.5 max-h-[54vh] overflow-y-auto pr-1 text-xs"></div>
    </div>
</div>

<!-- 5B. FILTER PAPER STOCK, MULTI-MACHINE & PREVENTIVE REPLACEMENT MODAL -->
<div id="filterPaperModal" class="stockms-modal-backdrop hidden fixed inset-0 z-[99935] bg-slate-900/65 backdrop-blur-md flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
    <div class="stockms-modal-card w-full max-w-6xl max-h-[92vh] overflow-y-auto rounded-3xl p-4 sm:p-6 shadow-2xl border border-slate-200 dark:border-slate-700 my-auto">
        <div class="flex flex-wrap justify-between items-center gap-3 mb-4 pb-3 border-b border-slate-200 dark:border-slate-700">
            <div class="flex items-center gap-3 min-w-0">
                <div class="w-10 h-10 rounded-xl bg-gradient-to-tr from-cyan-600 to-teal-500 text-white flex items-center justify-center text-lg shadow flex-shrink-0"><i class="fas fa-filter"></i></div>
                <div class="min-w-0">
                    <h3 class="text-base sm:text-lg font-extrabold text-slate-800 truncate">กระดาษกรองสุราหลังปรุง &amp; Preventive Change</h3>
                    <p class="text-[11px] text-slate-500">คุมสต็อกหลายยี่ห้อ/รุ่น • ตั้งค่า 1-2+ เครื่องกรอง • ตัดสต็อกและคำนวณ ลิตร/แผ่น อัตโนมัติ</p>
                </div>
            </div>
            <button type="button" onclick="window.StockMSUI.closeModal('filterPaperModal')" class="w-9 h-9 rounded-full hover:bg-slate-100 text-slate-500 flex items-center justify-center flex-shrink-0"><i class="fas fa-times"></i></button>
        </div>

        <div id="fpAlertBanner" class="hidden mb-3.5 space-y-1.5"></div>
        <div id="fpKpiStrip" class="grid grid-cols-2 lg:grid-cols-4 gap-2.5 mb-4"></div>

        <div class="flex flex-wrap gap-1.5 mb-4 border-b border-slate-200 pb-2.5">
            <button type="button" id="fpTabBtnReplace" onclick="window.StockMSUI.switchFilterPaperTab('replace')" class="px-3.5 py-2 rounded-xl bg-cyan-600 text-white text-xs font-extrabold shadow-xs flex items-center gap-1.5"><i class="fas fa-sync-alt"></i> เปลี่ยนกระดาษกรอง &amp; ประวัติ</button>
            <button type="button" id="fpTabBtnStock" onclick="window.StockMSUI.switchFilterPaperTab('stock')" class="px-3.5 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold flex items-center gap-1.5"><i class="fas fa-boxes"></i> สต็อกกระดาษกรอง (ยี่ห้อ/รุ่น)</button>
            <button type="button" id="fpTabBtnSettings" onclick="window.StockMSUI.switchFilterPaperTab('settings')" class="px-3.5 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold flex items-center gap-1.5"><i class="fas fa-sliders-h"></i> ตั้งค่าเครื่องกรอง &amp; แจ้งเตือน</button>
        </div>

        <!-- TAB 1: REPLACE FILTER PAPER & CYCLE HISTORY -->
        <div id="fpPaneReplace" class="space-y-4">
            <div class="grid grid-cols-1 lg:grid-cols-12 gap-4">
                <form id="fpReplaceForm" class="lg:col-span-5 p-3.5 sm:p-4 rounded-2xl bg-slate-50/80 border border-slate-200 space-y-3">
                    <div class="flex items-center justify-between gap-2">
                        <h4 class="text-xs sm:text-sm font-extrabold text-slate-800"><i class="fas fa-exchange-alt text-cyan-600 mr-1.5"></i> บันทึกเปลี่ยนกระดาษกรอง (ตัดสต็อกอัตโนมัติ)</h4>
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                            <label class="block text-[10px] font-bold text-slate-500 uppercase mb-1">เครื่องกรอง</label>
                            <select id="fpReplaceMachineSelect" onchange="window.StockMSUI.onFilterPaperMachineChange()" class="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-bold text-slate-800 outline-none"></select>
                        </div>
                        <div>
                            <label class="block text-[10px] font-bold text-slate-500 uppercase mb-1">วันที่-เวลาเปลี่ยน</label>
                            <input type="datetime-local" id="fpReplaceDate" required class="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-bold text-slate-800 outline-none">
                        </div>
                    </div>

                    <div id="fpMachineProgressBox" class="p-2.5 rounded-xl bg-white border border-slate-200 text-[11px]"></div>

                    <div>
                        <div class="flex items-center justify-between mb-1">
                            <label class="text-[10px] font-bold text-slate-500 uppercase">ปริมาณสุราหลังปรุงที่กรองในรอบนี้ (ลิตร)</label>
                            <span id="fpAutoVolHint" class="text-[10px] font-bold text-cyan-700"></span>
                        </div>
                        <input type="number" id="fpReplaceVolume" step="0.01" min="0" required oninput="window.StockMSUI.updateFilterPaperReplacePreview()" placeholder="เช่น 12000" class="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-extrabold text-slate-800 outline-none">
                    </div>

                    <div class="space-y-2">
                        <div class="flex items-center justify-between gap-2">
                            <label class="text-[10px] font-bold text-slate-500 uppercase">กระดาษกรองที่ใช้ (เพิ่มผสมได้ 2+ ยี่ห้อ/รุ่น)</label>
                            <button type="button" onclick="window.StockMSUI.addFilterPaperReplaceRow()" class="px-2 py-1 rounded-lg bg-cyan-50 hover:bg-cyan-100 text-cyan-700 border border-cyan-200 text-[10px] font-extrabold"><i class="fas fa-plus mr-1"></i> เพิ่มรุ่นผสม</button>
                        </div>
                        <div id="fpReplaceRows" class="space-y-2"></div>
                    </div>

                    <div>
                        <label class="block text-[10px] font-bold text-slate-500 uppercase mb-1">หมายเหตุรอบเปลี่ยน (ถ้ามี)</label>
                        <input type="text" id="fpReplaceNote" placeholder="เช่น ความดันหน้าเครื่องกรองสูง / กรองชุดปรุง Batch ล่าสุด" class="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs text-slate-700 outline-none">
                    </div>

                    <div id="fpReplaceLivePreview" class="p-2.5 rounded-xl bg-cyan-50/80 border border-cyan-200 text-[11px] font-bold text-cyan-900"></div>

                    <button type="submit" id="btnFpExecuteReplace" class="w-full py-2.5 rounded-xl bg-gradient-to-r from-cyan-600 to-teal-600 hover:from-cyan-700 hover:to-teal-700 text-white font-extrabold text-xs shadow-md transition flex items-center justify-center gap-2">
                        <i class="fas fa-check-circle"></i> ยืนยันเปลี่ยนกระดาษกรอง &amp; คำนวณ L/แผ่น
                    </button>
                </form>

                <div class="lg:col-span-7 p-3.5 sm:p-4 rounded-2xl bg-white border border-slate-200 flex flex-col min-w-0">
                    <div class="flex flex-wrap justify-between items-center gap-2 mb-3">
                        <h4 class="text-xs sm:text-sm font-extrabold text-slate-800"><i class="fas fa-history text-indigo-600 mr-1.5"></i> ตารางประวัติการเปลี่ยน &amp; อัตราการใช้กระดาษกรอง</h4>
                        <span id="fpHistoryCountBadge" class="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[10px] font-bold">0 รอบ</span>
                    </div>
                    <div class="overflow-x-auto flex-1 max-h-[52vh] rounded-xl border border-slate-200">
                        <table class="w-full text-xs text-left">
                            <thead class="bg-slate-100 text-[10px] font-bold uppercase text-slate-600 sticky top-0">
                                <tr>
                                    <th class="px-2.5 py-2">รอบ / วันที่</th>
                                    <th class="px-2.5 py-2">เครื่อง</th>
                                    <th class="px-2.5 py-2">ยี่ห้อ / รุ่น / จำนวน</th>
                                    <th class="px-2.5 py-2 text-right">สุราหลังปรุง (L)</th>
                                    <th class="px-2.5 py-2 text-right text-cyan-700">ลิตร/แผ่น</th>
                                    <th class="px-2.5 py-2 text-right">ต้นทุน (บาท)</th>
                                    <th class="px-2.5 py-2 text-center">ลบ</th>
                                </tr>
                            </thead>
                            <tbody id="fpHistoryTableBody" class="divide-y divide-slate-100"></tbody>
                        </table>
                    </div>
                </div>
            </div>
        </div>

        <!-- TAB 2: STOCK INVENTORY CRUD -->
        <div id="fpPaneStock" class="hidden space-y-4">
            <form id="fpItemForm" class="p-3.5 sm:p-4 rounded-2xl bg-slate-50/80 border border-slate-200 space-y-3">
                <input type="hidden" id="fpItemId" value="">
                <div class="flex flex-wrap justify-between items-center gap-2">
                    <h4 id="fpItemFormTitle" class="text-xs sm:text-sm font-extrabold text-slate-800"><i class="fas fa-plus-circle text-emerald-600 mr-1.5"></i> เพิ่ม / แก้ไขสต็อกกระดาษกรอง</h4>
                    <button type="button" onclick="window.StockMSUI.resetFilterPaperItemForm()" class="px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-[10px] font-bold text-slate-600">ล้างฟอร์มเพิ่มใหม่</button>
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
                    <div>
                        <label class="block text-[10px] font-bold text-slate-500 uppercase mb-1">ยี่ห้อกระดาษกรอง *</label>
                        <input type="text" id="fpItemBrand" required placeholder="เช่น Pall / Filtrox" class="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-bold outline-none">
                    </div>
                    <div>
                        <label class="block text-[10px] font-bold text-slate-500 uppercase mb-1">รุ่นกระดาษกรอง *</label>
                        <input type="text" id="fpItemModel" required placeholder="เช่น Supra K100" class="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-bold outline-none">
                    </div>
                    <div>
                        <label class="block text-[10px] font-bold text-slate-500 uppercase mb-1">ราคาต่อหน่วย (บ./แผ่น)</label>
                        <input type="number" id="fpItemPrice" step="0.01" min="0" value="0" required class="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-bold outline-none">
                    </div>
                    <div>
                        <label class="block text-[10px] font-bold text-slate-500 uppercase mb-1">คงเหลือในสต็อก (แผ่น)</label>
                        <input type="number" id="fpItemQty" step="1" min="0" value="0" required class="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-bold outline-none">
                    </div>
                    <div>
                        <label class="block text-[10px] font-bold text-rose-600 uppercase mb-1">เกณฑ์แจ้งเตือนใกล้หมด (แผ่น)</label>
                        <input type="number" id="fpItemMinStock" step="1" min="0" value="80" required class="w-full px-3 py-2 rounded-xl border border-rose-200 bg-rose-50/40 text-xs font-bold outline-none">
                    </div>
                    <div class="flex items-end">
                        <button type="submit" class="w-full py-2 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs shadow-sm">บันทึกรายการ</button>
                    </div>
                </div>
            </form>

            <div class="overflow-x-auto rounded-2xl border border-slate-200 bg-white">
                <table class="w-full text-xs text-left">
                    <thead class="bg-slate-100 text-[10px] font-bold uppercase text-slate-600">
                        <tr>
                            <th class="px-3 py-2.5">ยี่ห้อ / รุ่นกระดาษกรอง</th>
                            <th class="px-3 py-2.5 text-right">ราคา/แผ่น (บาท)</th>
                            <th class="px-3 py-2.5 text-right">คงเหลือ (แผ่น)</th>
                            <th class="px-3 py-2.5 text-right">เกณฑ์แจ้งเตือน</th>
                            <th class="px-3 py-2.5 text-right">มูลค่าคงคลัง (บาท)</th>
                            <th class="px-3 py-2.5 text-center">สถานะ</th>
                            <th class="px-3 py-2.5 text-center">จัดการ</th>
                        </tr>
                    </thead>
                    <tbody id="fpStockTableBody" class="divide-y divide-slate-100"></tbody>
                </table>
            </div>
        </div>

        <!-- TAB 3: MULTI-MACHINE & PREVENTIVE SETTINGS -->
        <div id="fpPaneSettings" class="hidden space-y-4">
            <div class="p-3.5 sm:p-4 rounded-2xl bg-amber-50/60 border border-amber-200 grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                    <label class="block text-[10px] font-extrabold text-amber-800 uppercase mb-1">เกณฑ์แจ้งเตือน Preventive ล่วงหน้า (% ของรอบเดิม)</label>
                    <input type="number" id="fpAlertPct" min="50" max="100" step="1" value="85" class="w-full px-3 py-2 rounded-xl border border-amber-300 bg-white text-xs font-bold outline-none">
                    <p class="text-[10px] text-amber-700 mt-1">ระบบเทียบปริมาณสุราปรุงสะสมตั้งแต่เปลี่ยนล่าสุดกับรอบก่อนหน้า (≥85% เตือนใกล้ถึงรอบ, ≥100% ครบกำหนดเปลี่ยน)</p>
                </div>
                <div>
                    <label class="block text-[10px] font-extrabold text-amber-800 uppercase mb-1">ปริมาตรเป้าหมายตั้งต้น กรณียังไม่เคยเปลี่ยนรอบแรก (ลิตร/รอบ, 0 = รอบันทึกรอบแรก)</label>
                    <input type="number" id="fpAlertFallbackVol" min="0" step="100" value="0" class="w-full px-3 py-2 rounded-xl border border-amber-300 bg-white text-xs font-bold outline-none">
                    <p class="text-[10px] text-amber-700 mt-1">กำหนดชั่วคราวเพื่อให้แจ้งเตือน Preventive ทำงานทันทีแม้ยังไม่จบรอบแรก</p>
                </div>
            </div>

            <div class="flex flex-wrap justify-between items-center gap-2">
                <h4 class="text-xs sm:text-sm font-extrabold text-slate-800"><i class="fas fa-cogs text-indigo-600 mr-1.5"></i> ตั้งค่าเครื่องกรอง (รองรับ 1, 2 เครื่องขึ้นไป &amp; ผสมหลายยี่ห้อต่อรอบ)</h4>
                <button type="button" onclick="window.StockMSUI.addFilterPaperMachine()" class="px-3 py-1.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 text-xs font-extrabold"><i class="fas fa-plus mr-1"></i> เพิ่มเครื่องกรอง</button>
            </div>
            <div id="fpMachinesConfigList" class="grid grid-cols-1 lg:grid-cols-2 gap-3"></div>
            <div class="flex justify-end">
                <button type="button" onclick="window.StockMSUI.submitFilterPaperSettings()" class="px-5 py-2.5 rounded-xl bg-gradient-to-r from-indigo-600 to-blue-600 text-white text-xs font-extrabold shadow-md"><i class="fas fa-save mr-1.5"></i> บันทึกการตั้งค่าเครื่องกรอง &amp; แจ้งเตือน</button>
            </div>
        </div>
    </div>
</div>

<!-- SEAMLESS CROSS-PAGE FULLSCREEN HOST FRAME -->
<iframe id="stockmsSeamlessHostFrame" class="hidden" title="StockMS Seamless View"></iframe>

<!-- 5C. PRIMARY ADMIN ONLY: CLOUD DB QUOTA MONITOR & 3-YEAR ARCHIVE MODAL -->
<div id="adminQuotaModal" class="stockms-modal-backdrop hidden">
    <div class="stockms-modal-card max-w-5xl p-4 sm:p-6">
        <div class="flex justify-between items-center mb-4 pb-3 border-b border-slate-200 flex-wrap gap-2">
            <div class="flex items-center gap-3">
                <div class="w-10 h-10 rounded-xl bg-gradient-to-tr from-emerald-600 to-teal-600 text-white flex items-center justify-center text-lg shadow"><i class="fas fa-tachometer-alt"></i></div>
                <div>
                    <div class="flex items-center gap-2 flex-wrap">
                        <h3 class="text-base sm:text-lg font-extrabold text-slate-900">โควต้าฐานข้อมูลกลาง — รายวัน &amp; รายเดือน</h3>
                        <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-50 text-emerald-700 border border-emerald-200">ID: admin เท่านั้น • ${escapeHtml(GROUP_NAME)} (${GROUP_EXPECTED_FACTORIES} โรงงาน)</span>
                    </div>
                    <p class="text-[11px] text-slate-500">ติดตาม Reads / Writes / Deletes / Network Egress / Storage พร้อมเครื่องมือ Archive รอบ 3 ปี (36 เดือน)</p>
                </div>
            </div>
            <div class="flex items-center gap-1.5">
                <button type="button" onclick="window.StockMSUI.openAdminQuotaModal(true)" class="px-3 py-1.5 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-bold border border-blue-200"><i class="fas fa-sync-alt mr-1"></i> อัปเดต</button>
                <button type="button" onclick="window.StockMSUI.resetAdminQuotaCounters()" class="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold border border-slate-200" title="รีเซ็ตตัวนับของเบราว์เซอร์เครื่องนี้"><i class="fas fa-undo mr-1"></i> รีเซ็ตตัวนับ</button>
                <button type="button" onclick="window.StockMSUI.closeModal('adminQuotaModal')" class="w-9 h-9 rounded-full hover:bg-slate-100 text-slate-400"><i class="fas fa-times"></i></button>
            </div>
        </div>
        <div id="adminQuotaModalBody" class="space-y-4"></div>
    </div>
</div>

<!-- 6. KOSMATE MOBILE APP SHELL (Beranda, Bottom Nav & Profil View) -->
<div id="kosmateMobileShell" class="hidden">
    <div class="kosmate-shell-wrap">
        <!-- Mobile Top Bar -->
        <div class="kosmate-top-bar">
            <div class="kosmate-greeting min-w-0">
                <h2 class="truncate" id="kmGreetingTitle">สวัสดี 👋</h2>
                <p class="truncate flex items-center gap-1.5">
                    <span id="kmFactorySub">-</span>
                    <span class="stockms-cloud-badge online stockms-cloud-status-target scale-90 origin-left"></span>
                </p>
            </div>
            <div class="flex items-center gap-1.5">
                <button type="button" id="kmBtnFilterPaperAlert" onclick="window.StockMSUI.openFilterPaperModal()" class="kosmate-icon-btn relative" title="กระดาษกรองสุราหลังปรุง">
                    <span id="kmFilterPaperBadge" class="stockms-qc-alert-badge hidden bg-cyan-600 text-white mr-0.5 text-[9px] min-w-[16px] h-[16px] px-1">0</span>
                    <i class="fas fa-filter text-cyan-600"></i>
                </button>
                <button type="button" id="kmBtnPendingQcReminder" onclick="window.StockMSUI.openQcPendingReminderModal()" class="kosmate-icon-btn stockms-qc-alert-btn" title="แจ้งเตือนกรอกผล QC ถัง ≥95% (เกิน 24 ชม.)">
                    <span id="kmPendingQcBadge" class="stockms-qc-alert-badge hidden bg-rose-600 text-white mr-0.5 text-[9px] min-w-[16px] h-[16px] px-1">0</span>
                    <i class="fas fa-flask text-amber-600"></i>
                </button>
                <button type="button" onclick="toggleAppFullscreen()" class="kosmate-icon-btn" title="ขยายเต็มหน้าจอ">
                    <i class="fas fa-expand stockms-fs-icon"></i>
                </button>
                <button type="button" onclick="window.StockMSUI.triggerQCAction()" class="kosmate-icon-btn" title="แจ้งเตือน QC">
                    <i class="fas fa-bell"></i>
                    <span id="kmQcBadge" class="hidden absolute -top-1 -right-1 w-4 h-4 rounded-full bg-rose-500 text-white text-[9px] font-black flex items-center justify-center">0</span>
                </button>
                <button type="button" onclick="toggleMobileAppLayout(true)" class="kosmate-icon-btn" title="มุมมอง Desktop เต็มหน้า">
                    <i class="fas fa-desktop text-blue-600"></i>
                </button>
            </div>
        </div>

        <!-- Admin Factory Switcher Strip on Mobile -->
        <div id="kmAdminSwitchBar" class="hidden mb-3 p-2.5 rounded-2xl bg-slate-800/95 backdrop-blur-md text-white flex items-center justify-between gap-2 text-xs shadow-sm border border-slate-700/60">
            <span class="font-bold whitespace-nowrap"><i class="fas fa-shield-alt text-amber-400 mr-1"></i> โรงงาน:</span>
            <select id="kmAdminFactorySelect" class="flex-1 bg-slate-900 text-white rounded-xl px-2.5 py-1.5 text-xs font-bold border border-slate-700 outline-none"></select>
            <button type="button" onclick="window.StockMSUI.openAdminCompareModal()" class="px-2.5 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 text-white font-bold whitespace-nowrap">เปรียบเทียบ</button>
        </div>

        <!-- Glassy Navigation Tabs V10 (Elegant Grey & White Theme) -->
        <div id="kmGlassyTabsV10" class="km-glassy-tabs-v10" role="tablist" aria-label="Mobile Glassy Navigation Tabs">
            <div id="kmGlassyTabIndicator" class="km-glassy-tab-indicator"></div>
            <button type="button" class="km-glassy-tab-btn active" data-km-v10-tab="home" data-tab-idx="0" onclick="window.StockMSUI.switchMobileTab('home')">
                <i class="fas fa-home"></i><span>หน้าหลัก</span>
            </button>
            <button type="button" class="km-glassy-tab-btn" data-km-v10-tab="tanks" data-tab-idx="1" onclick="window.StockMSUI.switchMobileTab('tanks')">
                <i class="fas fa-th-large"></i><span>คลังถัง</span>
            </button>
            <button type="button" class="km-glassy-tab-btn" data-km-v10-tab="reports" data-tab-idx="2" onclick="window.StockMSUI.switchMobileTab('reports')">
                <i class="fas fa-chart-bar"></i><span>รายงาน</span>
            </button>
            <button type="button" class="km-glassy-tab-btn" data-km-v10-tab="profile" data-tab-idx="3" onclick="window.StockMSUI.switchMobileTab('profile')">
                <i class="fas fa-user"></i><span>โปรไฟล์</span>
            </button>
        </div>

        <!-- HOME VIEW -->
        <div id="kmPaneHome" class="space-y-4">
            <!-- Glassy V10 Grey & White Hero Card -->
            <div class="kosmate-hero-card km-glassy-v10-card">
                <div class="flex justify-between items-start gap-2">
                    <div>
                        <div class="text-[11px] font-bold text-slate-500 uppercase tracking-wider">ปริมาณสุราคงคลังทั้งหมด</div>
                        <div class="text-2xl sm:text-3xl font-black tracking-tight mt-0.5 tabular-nums text-slate-900" id="kmHeroTotalVol">0 L</div>
                        <div class="text-[11px] text-slate-600 mt-0.5 tabular-nums">ความจุรวม <span id="kmHeroTotalCap" class="font-extrabold text-slate-900">0 L</span> (<span id="kmHeroUtilPct" class="font-extrabold text-emerald-700">0%</span>)</div>
                    </div>
                    <div class="w-11 h-11 rounded-2xl bg-slate-800 text-white flex items-center justify-center text-xl shadow-sm">
                        <i class="fas fa-warehouse"></i>
                    </div>
                </div>
                <div class="w-full h-2 bg-slate-200/90 rounded-full overflow-hidden mt-3">
                    <div id="kmHeroProgress" class="h-full bg-gradient-to-r from-slate-700 to-emerald-600 rounded-full transition-all duration-500" style="width: 0%"></div>
                </div>
                <div class="kosmate-hero-pills">
                    <span class="kosmate-hero-pill"><span class="w-2 h-2 rounded-full bg-emerald-500"></span> 70°: <b id="kmPill70">0 L</b></span>
                    <span class="kosmate-hero-pill"><span class="w-2 h-2 rounded-full bg-amber-500"></span> 40°: <b id="kmPill40">0 L</b></span>
                    <span class="kosmate-hero-pill"><span class="w-2 h-2 rounded-full bg-sky-500"></span> 35/30/28°: <b id="kmPillLow">0 L</b></span>
                </div>
            </div>

            <!-- 8-Icon Quick Actions Grid (4x2 KosMate Squircle Style) -->
            <div class="kosmate-quick-grid" id="kmQuickGrid"></div>

            <!-- Live Online Users Strip (Visible to ALL logged-in users) -->
            <div id="kmOnlineUsersStrip" onclick="window.StockMSUI.openOnlinePresenceAction()" class="p-2.5 rounded-2xl bg-white/90 border border-slate-200/80 shadow-xs flex flex-wrap items-center justify-between gap-2 cursor-pointer text-xs">
                <div class="flex items-center gap-1.5 font-extrabold text-emerald-700 whitespace-nowrap">
                    <span class="stockms-live-dot"></span>
                    <span>ผู้ใช้งานออนไลน์ (<b id="kmOnlineCount">0</b>):</span>
                </div>
                <div id="kmOnlineUsersPills" class="flex flex-wrap items-center gap-1"></div>
            </div>

            <!-- Dense 4-Column Live Tank Matrix (See More Tanks & Live Data on Mobile) -->
            <div id="kmTankMatrixSection" class="kosmate-recent-card">
                <div class="flex flex-wrap justify-between items-center gap-2 mb-2.5">
                    <div>
                        <h3 class="text-xs font-extrabold text-slate-800 uppercase tracking-wide flex items-center gap-1.5">
                            <i class="fas fa-th text-slate-600"></i> ข้อมูลถังสุราทั้งหมด (Live Tank Matrix)
                        </h3>
                        <p class="text-[10px] text-slate-400 font-semibold" id="kmTankMatrixSubtitle">แตะที่ถังเพื่อดูผังคลังหรือกรองประวัติ</p>
                    </div>
                    <div id="kmTankFilterPills" class="flex flex-wrap gap-1">
                        <button type="button" onclick="window.StockMSUI.setMobileTankFilter('ALL')" data-km-b="ALL" class="px-2 py-0.5 rounded-lg text-[10px] font-bold bg-slate-800 text-white">ทั้งหมด</button>
                        <button type="button" onclick="window.StockMSUI.setMobileTankFilter('Building_High')" data-km-b="Building_High" class="px-2 py-0.5 rounded-lg text-[10px] font-bold bg-slate-100 text-slate-600">โรงบ่ม</button>
                        <button type="button" onclick="window.StockMSUI.setMobileTankFilter('Building_110')" data-km-b="Building_110" class="px-2 py-0.5 rounded-lg text-[10px] font-bold bg-slate-100 text-slate-600">110</button>
                        <button type="button" onclick="window.StockMSUI.setMobileTankFilter('Building_111')" data-km-b="Building_111" class="px-2 py-0.5 rounded-lg text-[10px] font-bold bg-slate-100 text-slate-600">111</button>
                    </div>
                </div>
                <div id="kmMobileTankGrid" class="km-tank-matrix-grid"></div>
            </div>

            <!-- Recent Transactions Feed -->
            <div class="kosmate-recent-card">
                <div class="flex justify-between items-center mb-2">
                    <h3 class="text-sm font-extrabold text-slate-800 dark:text-slate-100">รายการเคลื่อนไหวล่าสุด</h3>
                    <button type="button" onclick="window.StockMSUI.openFullHistoryView()" class="text-xs font-bold text-blue-600 dark:text-blue-400">ดูทั้งหมด</button>
                </div>
                <div id="kmRecentTxList"></div>
            </div>
        </div>

        <!-- PROFILE VIEW (KosMate Profil Style) -->
        <div id="kmPaneProfile" class="hidden space-y-4">
            <div class="kosmate-recent-card flex flex-col items-center text-center py-5">
                <div class="w-16 h-16 rounded-full bg-gradient-to-tr from-blue-600 to-indigo-500 text-white flex items-center justify-center text-2xl font-black shadow-lg mb-2.5" id="kmProfileAvatar">S</div>
                <div class="text-base font-black text-slate-800 dark:text-white" id="kmProfileName">-</div>
                <div class="text-xs font-semibold text-slate-500 dark:text-slate-400" id="kmProfileMeta">-</div>
                <span class="mt-2 px-3 py-1 rounded-full text-[11px] font-bold bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 border border-blue-200/70" id="kmProfileFactoryBadge">-</span>
            </div>

            <div class="kosmate-profile-list">
                <button type="button" class="kosmate-profile-item" onclick="window.StockMSUI.openChangePasswordModal()">
                    <span class="flex items-center gap-3"><i class="fas fa-key text-blue-600 w-4"></i> เปลี่ยนรหัสผ่าน (Change Password)</span>
                    <i class="fas fa-chevron-right text-slate-400 text-xs"></i>
                </button>
                <button type="button" class="kosmate-profile-item" onclick="window.StockMSUI.triggerBackupAction()">
                    <span class="flex items-center gap-3"><i class="fas fa-file-export text-emerald-600 w-4"></i> สำรองข้อมูล (Backup JSON)</span>
                    <i class="fas fa-chevron-right text-slate-400 text-xs"></i>
                </button>
                <button type="button" id="kmBtnImportJson" class="kosmate-profile-item hidden" onclick="window.StockMSUI.triggerImportAction()">
                    <span class="flex items-center gap-3"><i class="fas fa-file-import text-amber-600 w-4"></i> นำเข้าไฟล์ข้อมูล (Import JSON • Admin)</span>
                    <i class="fas fa-chevron-right text-slate-400 text-xs"></i>
                </button>
                <button type="button" id="kmBtnAdminQuota" class="kosmate-profile-item hidden" onclick="window.StockMSUI.openAdminQuotaModal(false)">
                    <span class="flex items-center gap-2.5"><i class="fas fa-tachometer-alt text-emerald-600 w-4"></i> โควต้าฐานข้อมูล <span class="stockms-quota-pct-lbl px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[9px] font-black">0%</span></span>
                    <i class="fas fa-chevron-right text-slate-400 text-xs"></i>
                </button>
                <button type="button" id="kmBtnAdminUsers" class="kosmate-profile-item hidden" onclick="window.StockMSUI.openAdminUserModal()">
                    <span class="flex items-center gap-3"><i class="fas fa-users-cog text-indigo-600 w-4"></i> จัดการผู้ใช้งาน &amp; รหัสผ่าน (Admin)</span>
                    <i class="fas fa-chevron-right text-slate-400 text-xs"></i>
                </button>
                <button type="button" id="kmBtnAdminCompare" class="kosmate-profile-item hidden" onclick="window.StockMSUI.openAdminCompareModal()">
                    <span class="flex items-center gap-3"><i class="fas fa-balance-scale-right text-purple-600 w-4"></i> เปรียบเทียบทุกโรงงาน &amp; คำแนะนำ</span>
                    <i class="fas fa-chevron-right text-slate-400 text-xs"></i>
                </button>
                <button type="button" id="kmBtnAdminLogs" class="kosmate-profile-item hidden" onclick="window.StockMSUI.openAdminLogsModal()">
                    <span class="flex items-center gap-2.5"><i class="fas fa-history text-rose-600 w-4"></i> Logs &amp; ย้อนข้อมูล (Live) <span id="kmAdminLogsBadge" class="stockms-admin-logs-badge hidden px-1.5 py-0.5 rounded-full bg-rose-600 text-white text-[9px] font-black">0</span></span>
                    <i class="fas fa-chevron-right text-slate-400 text-xs"></i>
                </button>
                <button type="button" class="kosmate-profile-item" onclick="toggleMobileAppLayout(true)">
                    <span class="flex items-center gap-3"><i class="fas fa-desktop text-slate-600 w-4"></i> สลับเป็นมุมมองเต็มหน้า (Desktop View)</span>
                    <i class="fas fa-chevron-right text-slate-400 text-xs"></i>
                </button>
                <button type="button" class="kosmate-profile-item" onclick="toggleAppFullscreen()">
                    <span class="flex items-center gap-3"><i class="fas fa-expand text-slate-600 w-4 stockms-fs-icon"></i> <span class="stockms-fs-label">ขยายเต็มหน้าจอ</span></span>
                    <i class="fas fa-chevron-right text-slate-400 text-xs"></i>
                </button>
                <button type="button" class="kosmate-profile-item" onclick="window.StockMSUI.openFilterPaperModal()">
                    <span class="flex items-center gap-3"><i class="fas fa-filter text-cyan-600 w-4"></i> จัดการกระดาษกรอง &amp; อัตราใช้งาน</span>
                    <i class="fas fa-chevron-right text-slate-400 text-xs"></i>
                </button>
                <a id="kmCrossPageLink" href="dashboard.html" class="kosmate-profile-item">
                    <span class="flex items-center gap-3"><i class="fas fa-chart-pie text-rose-500 w-4"></i> <span id="kmCrossPageLabel">เปิด Executive Dashboard</span></span>
                    <i class="fas fa-chevron-right text-slate-400 text-xs"></i>
                </a>
            </div>

            <button type="button" onclick="stockmsLogout()" class="w-full py-3 rounded-2xl bg-rose-50 hover:bg-rose-100 text-rose-600 dark:bg-rose-950/50 dark:text-rose-400 font-extrabold text-sm border border-rose-200 dark:border-rose-800/60 flex items-center justify-center gap-2">
                <i class="fas fa-sign-out-alt"></i> ออกจากระบบ (Logout)
            </button>
        </div>

        <!-- Back-to-Mobile-Home Bar when viewing classic section inside mobile -->
        <div id="kmClassicReturnBar" class="hidden mb-3 flex items-center justify-between gap-2 p-2.5 rounded-2xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-800 text-xs">
            <button type="button" onclick="window.StockMSUI.switchMobileTab('home')" class="font-extrabold text-blue-700 dark:text-blue-300 flex items-center gap-1.5">
                <i class="fas fa-arrow-left"></i> กลับหน้าหลักมือถือ
            </button>
            <button type="button" onclick="toggleAppFullscreen()" class="px-2.5 py-1 rounded-xl bg-white dark:bg-slate-800 font-bold text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700">
                <i class="fas fa-expand stockms-fs-icon mr-1"></i> เต็มจอ
            </button>
        </div>
    </div>

    <!-- Radial Fan-Out Speed-Dial Overlay -->
    <div id="kosmateRadialMenuOverlay" class="kosmate-radial-overlay" aria-hidden="true" role="dialog" aria-label="เมนูลัดการจัดการคลังสุรา">
        <div id="kosmateRadialHint" class="kosmate-radial-hint">ลากนิ้วไปที่ปุ่มแล้วปล่อย</div>
        <div class="kosmate-radial-stage">
            <div class="kosmate-radial-dome"></div>

            <button type="button" class="kosmate-radial-item" data-radial-slot="0" data-radial-action="tx" data-radial-title="บันทึกรับ-จ่ายสุรา">
                <div class="kosmate-radial-circle">
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                        <rect x="3" y="6" width="18" height="12" rx="2.2"></rect>
                        <circle cx="12" cy="12" r="2.5"></circle>
                        <path d="M7 12h.01M17 12h.01"></path>
                    </svg>
                </div>
                <span class="kosmate-radial-label">รับ-จ่าย</span>
            </button>

            <button type="button" class="kosmate-radial-item" data-radial-slot="1" data-radial-action="daily" data-radial-title="รายงานประจำวัน">
                <div class="kosmate-radial-circle">
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                        <rect x="4" y="5" width="16" height="15" rx="2.2"></rect>
                        <path d="M8 3v4M16 3v4M4 10h16"></path>
                        <path d="m9.5 14.5 1.8 1.8 3.5-3.5"></path>
                    </svg>
                </div>
                <span class="kosmate-radial-label">รายวัน</span>
            </button>

            <button type="button" class="kosmate-radial-item" data-radial-slot="2" data-radial-action="qc" data-radial-title="ตรวจผล &amp; เฝ้าระวัง QC">
                <div class="kosmate-radial-circle">
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"></path>
                        <path d="M14 3v5h5"></path>
                        <path d="m9 15 2 2 4-4"></path>
                    </svg>
                </div>
                <span class="kosmate-radial-label">ตรวจ QC</span>
            </button>

            <button type="button" class="kosmate-radial-item" data-radial-slot="3" data-radial-action="layout" data-radial-title="ผังถังสุรา (Stock Layout)">
                <div class="kosmate-radial-circle">
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                        <rect x="4" y="4" width="6.5" height="6.5" rx="1.4"></rect>
                        <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.4"></rect>
                        <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.4"></rect>
                        <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.4"></rect>
                    </svg>
                </div>
                <span class="kosmate-radial-label">ผังถัง</span>
            </button>

            <button type="button" id="kosmateRadialCloseBtn" class="kosmate-radial-close-btn" aria-label="ปิดเมนูลัด">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M18 6 6 18M6 6l12 12"></path>
                </svg>
            </button>
        </div>
    </div>

    <!-- Fixed 5-Slot Bottom Navigation Bar -->
    <nav class="kosmate-bottom-nav" aria-label="Mobile Navigation">
        <button type="button" class="kosmate-nav-item active" data-km-tab="home" onclick="window.StockMSUI.switchMobileTab('home')">
            <i class="fas fa-home"></i>
            <span>หน้าหลัก</span>
        </button>
        <button type="button" class="kosmate-nav-item" data-km-tab="tanks" onclick="window.StockMSUI.switchMobileTab('tanks')">
            <i class="fas fa-th-large"></i>
            <span>คลังถัง</span>
        </button>
        <div class="kosmate-fab-wrap">
            <button type="button" id="kosmateMainFabBtn" class="kosmate-fab-btn" title="เมนูลัดการจัดการคลัง (แตะหรือกดค้างแล้วลาก)" aria-label="เปิดเมนูลัด">
                <i class="fas fa-plus"></i>
            </button>
        </div>
        <button type="button" class="kosmate-nav-item" data-km-tab="reports" onclick="window.StockMSUI.switchMobileTab('reports')">
            <i class="fas fa-chart-bar"></i>
            <span>รายงาน</span>
        </button>
        <button type="button" class="kosmate-nav-item" data-km-tab="profile" onclick="window.StockMSUI.switchMobileTab('profile')">
            <i class="fas fa-user"></i>
            <span>โปรไฟล์</span>
        </button>
    </nav>
</div>
        `;
        document.body.appendChild(root);

        if (isFrontendPage()) {
            // Keep Frontend.html's native 3-color login screen, sidebar, and mobile dock untouched;
            // retain only the shared Admin/Password/Logs/Compare modals on demand.
            ['authLoginOverlay', 'firstTimeSetupModal', 'kosmateMobileShell'].forEach(id => {
                document.getElementById(id)?.remove();
            });
            wireModalAndFormListeners();
            return;
        }

        // Inject Categorized User / Admin / Presence / Sync / Fullscreen Controls cleanly into 2-row header mounts
        const statusMount = document.getElementById('stockmsHeaderStatusMount');
        const adminMount = document.getElementById('stockmsHeaderAdminMount');
        if (statusMount && !document.getElementById('stockmsNavStatusCluster')) {
            statusMount.innerHTML = `
                <div id="stockmsNavStatusCluster" class="flex flex-wrap items-center justify-start xl:justify-end gap-1.5 w-full">
                    <!-- Group: บัญชี & สถานะ DB -->
                    <div class="stockms-nav-group">
                        <span id="navUserBadge" class="stockms-user-pill">
                            <i class="fas fa-industry"></i>
                            <span id="navUserName">-</span>
                        </span>
                        <span class="stockms-cloud-badge online stockms-cloud-status-target cursor-pointer" onclick="window.StockMSStorage && window.StockMSStorage.syncNow && window.StockMSStorage.syncNow()" title="คลิกเพื่อตรวจสอบหรือซิงค์ขึ้นฐานข้อมูล"></span>
                        <button type="button" id="navSnapshotSyncBtn" onclick="window.StockMSStorage.syncNow()" class="hidden btn-glass px-2 py-1 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 font-bold text-[10px] flex items-center gap-1 whitespace-nowrap" title="กดเพื่อซิงค์แคชที่ค้างอยู่ขึ้นฐานข้อมูล">
                            <i class="fas fa-sync-alt"></i> <span>ลองซิงค์ใหม่</span>
                        </button>
                    </div>

                    <!-- Group: คลังที่ดู & ผู้ใช้งานออนไลน์ & แจ้งเตือน QC -->
                    <div class="stockms-nav-group">
                        <div id="navAdminFactoryWrap" class="hidden items-center gap-1">
                            <label class="text-[10px] font-extrabold text-indigo-700 whitespace-nowrap">คลัง:</label>
                            <select id="navAdminFactorySelect" class="px-1.5 py-0.5 rounded-lg border border-indigo-300/70 bg-white text-[11px] font-extrabold text-indigo-700 outline-none cursor-pointer max-w-[165px]"></select>
                        </div>
                        <div id="navAdminOnlineUsersWrap" class="hidden items-center gap-1 cursor-pointer px-1 py-0.5 rounded-lg hover:bg-emerald-50/70" onclick="window.StockMSUI.openOnlinePresenceAction()" title="คลิกเพื่อดูผู้ใช้งานออนไลน์ทั้งหมด">
                            <span class="text-[10px] font-extrabold text-emerald-700 flex items-center gap-1 whitespace-nowrap">
                                <span class="stockms-live-dot"></span> ออนไลน์ <b id="navAdminOnlineCount">0</b>
                            </span>
                            <div id="navAdminOnlineUsersList" class="hidden 2xl:flex flex-wrap items-center gap-1"></div>
                        </div>
                        <button type="button" id="navBtnPendingQcReminder" onclick="window.StockMSUI.openQcPendingReminderModal()" class="hidden btn-glass stockms-qc-alert-btn px-2 py-1 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300/90 font-bold text-[11px] items-center gap-1 whitespace-nowrap" title="แจ้งเตือนกรอกผลวิเคราะห์ถัง ≥95% (เกิน 24 ชั่วโมง)">
                            <span id="navPendingQcBadge" class="stockms-qc-alert-badge hidden bg-rose-600 text-white">0</span>
                            <i class="fas fa-flask text-rose-500"></i>
                            <span>รอผล QC</span>
                        </button>
                    </div>

                    <!-- Group: เซสชัน & มุมมอง -->
                    <div class="stockms-nav-group">
                        <button type="button" onclick="window.StockMSUI.openChangePasswordModal()" class="btn-glass px-2 py-1 rounded-xl bg-white/90 hover:bg-white text-slate-700 border border-slate-200/80 font-bold text-[11px] flex items-center gap-1 whitespace-nowrap" title="เปลี่ยนรหัสผ่าน">
                            <i class="fas fa-key text-blue-600"></i><span class="hidden 2xl:inline">รหัสผ่าน</span>
                        </button>
                        <button type="button" onclick="toggleMobileAppLayout(false)" class="btn-glass px-2 py-1 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200/80 font-bold text-[11px] flex items-center gap-1 whitespace-nowrap" title="สลับเป็นหน้าจอมือถือ">
                            <i class="fas fa-mobile-alt"></i><span class="hidden xl:inline">มือถือ</span>
                        </button>
                        <button type="button" onclick="toggleAppFullscreen()" class="btn-glass px-2 py-1 rounded-xl bg-white/90 hover:bg-white text-slate-700 border border-slate-200/80 font-bold text-[11px] flex items-center gap-1 whitespace-nowrap" title="ขยายเต็มหน้าจอ">
                            <i class="fas fa-expand stockms-fs-icon text-indigo-500"></i><span class="stockms-fs-label hidden 2xl:inline">เต็มจอ</span>
                        </button>
                        <button type="button" onclick="stockmsLogout()" class="btn-glass px-2 py-1 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200/80 font-bold text-[11px] flex items-center gap-1 whitespace-nowrap" title="ออกจากระบบ">
                            <i class="fas fa-sign-out-alt"></i><span>ออก</span>
                        </button>
                    </div>
                </div>
            `;
            if (adminMount && !document.getElementById('stockmsHeaderAdminGroup')) {
                adminMount.innerHTML = `
                    <div id="stockmsHeaderAdminGroup" class="hidden stockms-nav-group items-center">
                        <span class="stockms-nav-group-label hidden 2xl:inline">ผู้ดูแล</span>
                        <button type="button" id="navBtnAdminCompare" onclick="window.StockMSUI.openAdminCompareModal()" class="hidden btn-glass px-2 py-1 rounded-lg bg-gradient-to-r from-blue-600 to-indigo-600 text-white font-bold text-[11px] shadow-sm items-center gap-1 whitespace-nowrap" title="เปรียบเทียบทุกโรงงาน & คำแนะนำ">
                            <i class="fas fa-balance-scale-right"></i> <span>เทียบโรงงาน</span>
                        </button>
                        <button type="button" id="navBtnAdminQuota" onclick="window.StockMSUI.openAdminQuotaModal(false)" class="hidden btn-glass px-2 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 font-bold text-[11px] items-center gap-1 whitespace-nowrap" title="ดูโควต้าฐานข้อมูลกลาง รายวัน/รายเดือน (เฉพาะ admin)">
                            <span class="stockms-quota-dot w-2 h-2 rounded-full bg-emerald-500"></span>
                            <span>โควต้า DB</span>
                            <span class="stockms-quota-pct-lbl text-[10px] font-black tabular-nums">0%</span>
                        </button>
                        <button type="button" id="navBtnAdminLogs" onclick="window.StockMSUI.openAdminLogsModal()" class="hidden btn-glass px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 font-bold text-[11px] items-center gap-1 whitespace-nowrap" title="ดู Logs & ย้อนข้อมูล (On-Demand)">
                            <span class="stockms-live-dot"></span>
                            <i class="fas fa-history"></i> <span>Logs</span>
                            <span id="navAdminLogsBadge" class="stockms-admin-logs-badge hidden px-1.5 py-0.5 rounded-full bg-rose-600 text-white text-[9px] font-black leading-none">0</span>
                        </button>
                        <button type="button" id="navBtnAdminUsers" onclick="window.StockMSUI.openAdminUserModal()" class="hidden btn-glass px-2 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200/80 font-bold text-[11px] items-center gap-1 whitespace-nowrap" title="จัดการบัญชีผู้ใช้">
                            <i class="fas fa-users-cog"></i> <span>ผู้ใช้</span>
                        </button>
                    </div>
                `;
            }
        } else {
            // Fallback for dashboard.html (single clean second row inside flex-wrap navbar)
            const navContainer = document.querySelector('body > nav > div.container');
            if (navContainer && !document.getElementById('stockmsNavControlBar')) {
                const bar = document.createElement('div');
                bar.id = 'stockmsNavControlBar';
                bar.className = 'w-full flex flex-wrap items-center justify-between gap-2 pt-2 mt-1 border-t border-slate-200/70 text-xs';
                bar.innerHTML = `
                    <div class="flex flex-wrap items-center gap-1.5">
                        <div class="stockms-nav-group">
                            <span id="navUserBadge" class="stockms-user-pill">
                                <i class="fas fa-industry"></i>
                                <span id="navUserName">-</span>
                            </span>
                            <span class="stockms-cloud-badge online stockms-cloud-status-target cursor-pointer" onclick="window.StockMSStorage && window.StockMSStorage.syncNow && window.StockMSStorage.syncNow()" title="คลิกเพื่อตรวจสอบหรือซิงค์ขึ้นฐานข้อมูล"></span>
                            <button type="button" id="navSnapshotSyncBtn" onclick="window.StockMSStorage.syncNow()" class="hidden btn-glass px-2 py-1 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 font-bold text-[10px] flex items-center gap-1 whitespace-nowrap">
                                <i class="fas fa-sync-alt"></i> <span>ลองซิงค์ใหม่</span>
                            </button>
                        </div>
                        <div id="navAdminFactoryWrap" class="hidden stockms-nav-group items-center gap-1.5">
                            <label class="text-[10px] font-extrabold text-indigo-700">คลัง:</label>
                            <select id="navAdminFactorySelect" class="px-2 py-1 rounded-lg border border-indigo-300/70 bg-white text-[11px] font-extrabold text-indigo-700 outline-none cursor-pointer"></select>
                        </div>
                        <div id="navAdminOnlineUsersWrap" class="hidden stockms-nav-group items-center gap-1.5 cursor-pointer" onclick="window.StockMSUI.openOnlinePresenceAction()">
                            <span class="text-[10px] font-extrabold text-emerald-700 flex items-center gap-1 whitespace-nowrap">
                                <span class="stockms-live-dot"></span> ออนไลน์ <b id="navAdminOnlineCount">0</b>
                            </span>
                            <div id="navAdminOnlineUsersList" class="flex flex-wrap items-center gap-1"></div>
                        </div>
                        <button type="button" id="navBtnFilterPaperAlert" onclick="window.StockMSUI.openFilterPaperModal()" class="btn-glass px-2.5 py-1 rounded-xl bg-cyan-50 hover:bg-cyan-100 text-cyan-800 border border-cyan-300/90 font-bold text-[11px] flex items-center gap-1.5 whitespace-nowrap">
                            <span id="navFilterPaperBadge" class="stockms-qc-alert-badge hidden bg-rose-600 text-white">0</span>
                            <i class="fas fa-filter text-cyan-600"></i>
                            <span>กระดาษกรอง</span>
                        </button>
                        <button type="button" id="navBtnPendingQcReminder" onclick="window.StockMSUI.openQcPendingReminderModal()" class="hidden btn-glass stockms-qc-alert-btn px-2.5 py-1 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300/90 font-bold text-[11px] items-center gap-1 whitespace-nowrap">
                            <span id="navPendingQcBadge" class="stockms-qc-alert-badge hidden bg-rose-600 text-white">0</span>
                            <i class="fas fa-flask text-rose-500"></i>
                            <span>รอผล QC</span>
                        </button>
                    </div>
                    <div class="flex flex-wrap items-center gap-1.5">
                        <div id="stockmsHeaderAdminGroup" class="hidden stockms-nav-group items-center">
                            <button type="button" id="navBtnAdminCompare" onclick="window.StockMSUI.openAdminCompareModal()" class="hidden btn-glass px-2.5 py-1.5 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 text-white font-bold text-[11px] shadow-sm items-center gap-1 whitespace-nowrap">
                                <i class="fas fa-balance-scale-right"></i> เทียบโรงงาน
                            </button>
                            <button type="button" id="navBtnAdminQuota" onclick="window.StockMSUI.openAdminQuotaModal(false)" class="hidden btn-glass px-2 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 font-bold text-[11px] items-center gap-1 whitespace-nowrap">
                                <span class="stockms-quota-dot w-2 h-2 rounded-full bg-emerald-500"></span> โควต้า DB <span class="stockms-quota-pct-lbl text-[10px] font-black tabular-nums">0%</span>
                            </button>
                            <button type="button" id="navBtnAdminLogs" onclick="window.StockMSUI.openAdminLogsModal()" class="hidden btn-glass px-2.5 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 font-bold text-[11px] items-center gap-1 whitespace-nowrap">
                                <span class="stockms-live-dot"></span>
                                <i class="fas fa-history"></i> Logs
                                <span id="navAdminLogsBadge" class="stockms-admin-logs-badge hidden px-1.5 py-0.5 rounded-full bg-rose-600 text-white text-[9px] font-black leading-none">0</span>
                            </button>
                            <button type="button" id="navBtnAdminUsers" onclick="window.StockMSUI.openAdminUserModal()" class="hidden btn-glass px-2.5 py-1.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200/80 font-bold text-[11px] items-center gap-1 whitespace-nowrap">
                                <i class="fas fa-users-cog"></i> ผู้ใช้
                            </button>
                        </div>
                        <div class="stockms-nav-group">
                            <button type="button" onclick="window.StockMSUI.openChangePasswordModal()" class="btn-glass px-2 py-1 rounded-xl bg-white/90 hover:bg-white text-slate-700 border border-slate-200/80 font-bold text-[11px] flex items-center gap-1 whitespace-nowrap">
                                <i class="fas fa-key text-blue-600"></i> รหัสผ่าน
                            </button>
                            <button type="button" onclick="toggleMobileAppLayout(false)" class="btn-glass px-2 py-1 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200/80 font-bold text-[11px] flex items-center gap-1 whitespace-nowrap">
                                <i class="fas fa-mobile-alt"></i> มือถือ
                            </button>
                            <button type="button" onclick="toggleAppFullscreen()" class="btn-glass px-2 py-1 rounded-xl bg-white/90 hover:bg-white text-slate-700 border border-slate-200/80 font-bold text-[11px] flex items-center gap-1 whitespace-nowrap">
                                <i class="fas fa-expand stockms-fs-icon text-indigo-500"></i> <span class="stockms-fs-label">เต็มจอ</span>
                            </button>
                            <button type="button" onclick="stockmsLogout()" class="btn-glass px-2 py-1 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200/80 font-bold text-[11px] flex items-center gap-1 whitespace-nowrap">
                                <i class="fas fa-sign-out-alt"></i> ออก
                            </button>
                        </div>
                    </div>
                `;
                navContainer.appendChild(bar);
            }
        }

        wireModalAndFormListeners();
    }

    function wireModalAndFormListeners() {
        const enterLoginBtn = document.getElementById('btnEnterLoginForm');
        if (enterLoginBtn) {
            enterLoginBtn.addEventListener('click', () => {
                document.getElementById('authLoginOverlay')?.classList.add('login-stage-active');
                setTimeout(() => document.getElementById('loginUsername')?.focus(), 120);
            });
        }
        const backWelcomeBtn = document.getElementById('btnBackToWelcome');
        if (backWelcomeBtn) {
            backWelcomeBtn.addEventListener('click', () => {
                document.getElementById('authLoginOverlay')?.classList.remove('login-stage-active');
            });
        }
        ['loginUsername', 'loginPassword'].forEach(inpId => {
            document.getElementById(inpId)?.addEventListener('focus', () => {
                document.getElementById('authLoginOverlay')?.classList.add('login-stage-active');
            });
        });

        const loginForm = document.getElementById('stockmsLoginForm');
        if (loginForm) {
            loginForm.addEventListener('submit', async (e) => {
                e.preventDefault();
                const btn = document.getElementById('loginSubmitBtn');
                const errBox = document.getElementById('loginErrorBox');
                errBox.classList.add('hidden');
                const origHtml = btn.innerHTML;
                btn.disabled = true;
                btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> <span>กำลังตรวจสอบสิทธิ์...</span>';
                try {
                    const u = document.getElementById('loginUsername').value;
                    const p = document.getElementById('loginPassword').value;
                    const rem = document.getElementById('loginRememberMe').checked;
                    await performLogin(u, p, rem);
                } catch (err) {
                    errBox.textContent = sanitizeCloudErrorMessage(err) || 'เข้าสู่ระบบไม่สำเร็จ';
                    errBox.classList.remove('hidden');
                } finally {
                    btn.disabled = false;
                    btn.innerHTML = origHtml;
                }
            });
        }

        const eyeBtn = document.getElementById('toggleLoginPwdBtn');
        if (eyeBtn) {
            eyeBtn.addEventListener('click', () => {
                const pwd = document.getElementById('loginPassword');
                const icon = eyeBtn.querySelector('i');
                if (pwd.type === 'password') {
                    pwd.type = 'text';
                    icon.className = 'fas fa-eye-slash';
                } else {
                    pwd.type = 'password';
                    icon.className = 'fas fa-eye';
                }
            });
        }

        // First-time onboarding buttons
        const ftImportBtn = document.getElementById('btnFirstTimeImport');
        const ftFileInput = document.getElementById('firstTimeImportInput');
        if (ftImportBtn && ftFileInput) {
            ftImportBtn.addEventListener('click', () => ftFileInput.click());
            ftFileInput.addEventListener('change', async (e) => {
                if (!isAdminSession()) { ftFileInput.value = ''; return; }
                const file = e.target.files[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = async (ev) => {
                    try {
                        const imported = JSON.parse(ev.target.result);
                        if (!imported || typeof imported !== 'object' || Array.isArray(imported)) {
                            throw new Error('โครงสร้างไฟล์ JSON ไม่ถูกต้อง');
                        }
                        const rawTxs = Array.isArray(imported.transactions)
                            ? imported.transactions
                            : (Array.isArray(imported.liquor_transactions) ? imported.liquor_transactions : []);
                        const rawTanks = imported.customTanks || imported.custom_tanks;
                        const buildingsToImport = imported.customBuildings || imported.custom_buildings || UNIFIED_DEFAULT_BUILDINGS;
                        const firstBldgKey = Object.keys(buildingsToImport)[0] || 'Building_High';
                        const activeFactory = getActiveFactoryId();
                        const reg = getLocalUsersRegistry();
                        const userMeta = reg[activeFactory] || {};
                        const legacyMap = { "B_70_Large": "Building_High", "B_70": "Building_110", "B_40": "Building_111" };
                        let tanksToImport = Array.isArray(rawTanks) && rawTanks.length ? rawTanks : JSON.parse(JSON.stringify(UNIFIED_DEFAULT_TANKS));
                        tanksToImport = tanksToImport.map(t => {
                            const copy = { ...t };
                            const tid = String(copy.id || '');
                            if (legacyMap[copy.b] && buildingsToImport[legacyMap[copy.b]]) copy.b = legacyMap[copy.b];
                            else if (!buildingsToImport[copy.b]) {
                                if (tid.includes('111') && buildingsToImport['Building_111']) copy.b = 'Building_111';
                                else if (tid.includes('110') && buildingsToImport['Building_110']) copy.b = 'Building_110';
                                else copy.b = buildingsToImport['Building_High'] ? 'Building_High' : firstBldgKey;
                            }
                            return copy;
                        });

                        const rawPlan = { ...(imported.planningData || imported.planning_data || {}) };
                        const extractedFp = imported.filterPaperData || imported.filter_paper_data || rawPlan.filterPaper;
                        const extractedDeg = imported.customDegreeGroups || imported.custom_degree_groups || rawPlan.degreeGroups;
                        delete rawPlan.filterPaper;
                        delete rawPlan.degreeGroups;

                        const payload = {
                            username: activeFactory,
                            factoryName: userMeta.displayName || activeFactory,
                            initialized: true,
                            updatedAt: new Date().toISOString(),
                            liquor_transactions: rawTxs,
                            tank_config: imported.tankConfig || imported.tank_config || {},
                            active_tanks: { high: null, deg40: null, nextHigh: null, next40: null, ...(imported.activeTanks || imported.active_tanks || {}) },
                            planning_data: { highSupply: 0, highUsage: 0, deg40Usage: 0, deg35Usage: 0, deg30Usage: 0, deg28Usage: 0, ...rawPlan },
                            custom_tanks: tanksToImport,
                            custom_buildings: buildingsToImport,
                            custom_degree_groups: normalizeDegreeGroups(extractedDeg),
                            global_settings: imported.globalSettings || imported.global_settings || { cap40: 1568000, cap35: 1568000, cap30: 1568000, cap28: 1568000, cap70: 0 },
                            tank_settings_history: imported.tankSettingsHistory || imported.tank_settings_history || [],
                            custom_qc_limits: imported.customQCLimits || imported.custom_qc_limits || {},
                            filter_paper_data: normalizeFilterPaperData(extractedFp)
                        };
                        if (typeof Swal !== 'undefined') {
                            Swal.fire({
                                title: 'กำลังนำเข้าและอัปโหลดขึ้นคลาวด์...',
                                text: `กำลังแบ่งชุดข้อมูล ${payload.liquor_transactions.length.toLocaleString()} รายการอย่างปลอดภัย กรุณารอสักครู่`,
                                allowOutsideClick: false,
                                didOpen: () => Swal.showLoading()
                            });
                        }
                        const beforePayload = clonePayloadSnapshot(readTenantLocalPayload(activeFactory));
                        writeTenantLocalPayload(activeFactory, payload);
                        applyPayloadToWorkingLocalStorage(payload, activeFactory);
                        if (fbDb && fbAuth?.currentUser) await ensureCloudUserDocExists(activeFactory);
                        let savedCloud = await saveFactoryToCloudNow(activeFactory, payload);
                        if (!savedCloud && fbDb && fbAuth?.currentUser) {
                            savedCloud = await saveFactoryToCloudNow(activeFactory, payload);
                        }
                        await writeAuditLog('FIRST_TIME_IMPORT', activeFactory, {
                            category: 'data',
                            actionLabel: 'นำเข้าข้อมูลครั้งแรก',
                            summaryText: `นำเข้าข้อมูล Backup ให้โรงงาน ${activeFactory} (${payload.liquor_transactions.length} รายการ)`,
                            beforePayload,
                            afterPayload: payload,
                            canRollback: true
                        });
                        closeModal('firstTimeSetupModal');
                        triggerHostPageReload();
                        refreshMobileShellData();
                        if (typeof Swal !== 'undefined') {
                            if (fbDb && fbAuth?.currentUser && !savedCloud) {
                                const errInfo = lastCloudSaveError ? ` [${lastCloudSaveError.code}/${lastCloudSaveError.stage}: ${sanitizeCloudErrorMessage(lastCloudSaveError.message)}]` : '';
                                Swal.fire('นำเข้าข้อมูลในเครื่องแล้ว (รอซิงค์)', `ไม่สามารถส่งข้อมูลขึ้นฐานข้อมูลกลางได้ชั่วคราว${errInfo} กรุณากดปุ่มซิงค์ข้อมูลด้านบนอีกครั้ง`, 'warning');
                            } else {
                                Swal.fire('นำเข้าข้อมูลสำเร็จ!', `เริ่มใช้งานฐานข้อมูลโรงงาน ${activeFactory} แล้ว (${payload.liquor_transactions.length.toLocaleString()} รายการ)`, 'success');
                            }
                        }
                    } catch (err) {
                        if (typeof Swal !== 'undefined') Swal.fire('ไฟล์ไม่ถูกต้อง', sanitizeCloudErrorMessage(err), 'error');
                    }
                    ftFileInput.value = '';
                };
                reader.readAsText(file);
            });
        }

        const ftFreshBtn = document.getElementById('btnFirstTimeFresh');
        if (ftFreshBtn) {
            ftFreshBtn.addEventListener('click', async () => {
                if (isReadOnlySession()) { notifyReadOnlyBlocked(); return; }
                const activeFactory = getActiveFactoryId();
                const reg = getLocalUsersRegistry();
                const userMeta = reg[activeFactory] || {};
                const beforePayload = clonePayloadSnapshot(readTenantLocalPayload(activeFactory));
                const payload = getDefaultFactoryPayload(activeFactory, userMeta.displayName);
                payload.initialized = true;
                writeTenantLocalPayload(activeFactory, payload);
                applyPayloadToWorkingLocalStorage(payload, activeFactory);
                if (fbDb && fbAuth?.currentUser) await ensureCloudUserDocExists(activeFactory);
                let savedCloud = await saveFactoryToCloudNow(activeFactory, payload);
                if (!savedCloud && fbDb && fbAuth?.currentUser) {
                    savedCloud = await saveFactoryToCloudNow(activeFactory, payload);
                }
                await writeAuditLog('FIRST_TIME_FRESH_START', activeFactory, {
                    category: 'data',
                    actionLabel: 'เริ่มต้นฐานข้อมูลใหม่',
                    summaryText: `สร้างโครงสร้างฐานข้อมูลเปล่าเริ่มต้นให้โรงงาน ${activeFactory}`,
                    beforePayload,
                    afterPayload: payload,
                    canRollback: true
                });
                closeModal('firstTimeSetupModal');
                triggerHostPageReload();
                refreshMobileShellData();
                if (typeof Swal !== 'undefined') {
                    if (fbDb && fbAuth?.currentUser && !savedCloud) {
                        Swal.fire('สร้างข้อมูลในเครื่องแล้ว (รอซิงค์)', 'ไม่สามารถส่งข้อมูลขึ้นฐานข้อมูลกลางได้ชั่วคราว กรุณากดปุ่มซิงค์ข้อมูลด้านบนเมื่อออนไลน์พร้อมเพื่อให้เครื่องอื่นจำสถานะ', 'warning');
                    } else {
                        Swal.fire('พร้อมใช้งานแล้ว!', `สร้างฐานข้อมูลเริ่มต้นสำหรับ ${activeFactory} เรียบร้อย`, 'success');
                    }
                }
            });
        }

        // Change password form
        const cpForm = document.getElementById('changePasswordForm');
        if (cpForm) {
            cpForm.addEventListener('submit', async (e) => {
                e.preventDefault();
                const errBox = document.getElementById('cpErrorBox');
                const submitBtn = cpForm.querySelector('button[type="submit"]');
                if (submitBtn && submitBtn.disabled) return;
                errBox.classList.add('hidden');
                const origHtml = submitBtn ? submitBtn.innerHTML : '';
                if (submitBtn) {
                    submitBtn.disabled = true;
                    submitBtn.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i> กำลังบันทึก...';
                }
                try {
                    await changeOwnPassword(
                        document.getElementById('cpCurrent').value,
                        document.getElementById('cpNew').value,
                        document.getElementById('cpConfirm').value
                    );
                    closeModal('changePasswordModal');
                    cpForm.reset();
                    if (typeof Swal !== 'undefined') {
                        Swal.fire({
                            icon: 'success',
                            title: 'เปลี่ยนรหัสผ่านสำเร็จ!',
                            text: 'รหัสผ่านใหม่ถูกบันทึกและซิงค์แล้ว สามารถใช้งานต่อได้ทันที และใช้รหัสผ่านใหม่ในการเข้าสู่ระบบครั้งถัดไป',
                            confirmButtonColor: '#059669'
                        });
                    } else {
                        alert('เปลี่ยนรหัสผ่านสำเร็จ! สามารถใช้รหัสผ่านใหม่ในการเข้าสู่ระบบครั้งถัดไปได้ทันที');
                    }
                } catch (err) {
                    errBox.textContent = sanitizeCloudErrorMessage(err) || 'เปลี่ยนรหัสผ่านไม่สำเร็จ';
                    errBox.classList.remove('hidden');
                } finally {
                    if (submitBtn) {
                        submitBtn.disabled = false;
                        submitBtn.innerHTML = origHtml;
                    }
                }
            });
        }

        // Admin add or edit user form
        const addUserForm = document.getElementById('adminAddUserForm');
        if (addUserForm) {
            addUserForm.addEventListener('submit', async (e) => {
                e.preventDefault();
                try {
                    const origUsername = document.getElementById('adminEditOriginalUsername')?.value || '';
                    const usernameRaw = document.getElementById('adminNewUsername').value;
                    const displayName = document.getElementById('adminNewDisplayName').value;
                    const password = document.getElementById('adminNewPassword').value;
                    const role = document.getElementById('adminNewRole').value;
                    if (origUsername) {
                        const editRes = await adminUpdateExistingUser({
                            originalUsernameRaw: origUsername,
                            usernameRaw,
                            displayName,
                            password,
                            role
                        });
                        cancelAdminEditUser();
                        if (editRes?.__kickedSelf) {
                            closeModal('adminUserManagerModal');
                            await forceLogoutDueToPasswordChange(editRes.username, {
                                changedBy: editRes.username,
                                isSelf: true
                            });
                        } else {
                            await renderAdminUsersTable();
                            if (typeof Swal !== 'undefined') {
                                const targetU = parseUsername(usernameRaw);
                                Swal.fire('อัปเดตสำเร็จ!', editRes?.__passwordChanged
                                    ? `อัปเดตข้อมูลและรหัสผ่านใหม่ของ ${targetU} แล้ว (ระบบออกจากระบบทุกหน้าจอที่ล็อกอินด้วย ${targetU} อัตโนมัติ)`
                                    : `แก้ไขข้อมูลบัญชี ${targetU} เรียบร้อยแล้ว`, 'success');
                            }
                        }
                    } else {
                        await adminCreateOrResetUser({ usernameRaw, displayName, password, role, isEdit: false });
                        addUserForm.reset();
                        await renderAdminUsersTable();
                        if (typeof Swal !== 'undefined') Swal.fire('เพิ่มผู้ใช้งานสำเร็จ!', `สร้างบัญชี ${parseUsername(usernameRaw)} เรียบร้อยแล้ว`, 'success');
                    }
                } catch (err) {
                    if (typeof Swal !== 'undefined') Swal.fire('เกิดข้อผิดพลาด', sanitizeCloudErrorMessage(err), 'error');
                }
            });
        }

        // Admin factory switcher dropdowns
        const navSel = document.getElementById('navAdminFactorySelect');
        if (navSel) navSel.addEventListener('change', (e) => window.StockMSAuth.switchAdminFactory(e.target.value));
        const kmSel = document.getElementById('kmAdminFactorySelect');
        if (kmSel) kmSel.addEventListener('change', (e) => window.StockMSAuth.switchAdminFactory(e.target.value));

        const logFilterUser = document.getElementById('adminLogFilterUser');
        if (logFilterUser) logFilterUser.addEventListener('change', () => renderAdminLogsModal());
        const logFilterCat = document.getElementById('adminLogFilterCategory');
        if (logFilterCat) logFilterCat.addEventListener('change', () => renderAdminLogsModal());
        const logSearch = document.getElementById('adminLogSearchInput');
        if (logSearch) logSearch.addEventListener('input', () => renderAdminLogsModal());

        const fpReplaceForm = document.getElementById('fpReplaceForm');
        if (fpReplaceForm) {
            fpReplaceForm.addEventListener('submit', async (e) => {
                e.preventDefault();
                await submitFilterPaperReplace();
            });
        }
        const fpItemForm = document.getElementById('fpItemForm');
        if (fpItemForm) {
            fpItemForm.addEventListener('submit', async (e) => {
                e.preventDefault();
                await submitFilterPaperItem();
            });
        }

        bindRadialFabMenuEvents();
    }

    function showLoginOverlay() {
        document.getElementById('stockmsLoginForm')?.reset();
        const errBox = document.getElementById('loginErrorBox');
        if (errBox) {
            errBox.textContent = '';
            errBox.classList.add('hidden');
        }
        const el = document.getElementById('authLoginOverlay');
        if (el) {
            el.classList.remove('login-stage-active');
            el.classList.remove('hidden');
        }
    }

    function closeModal(id) {
        const el = document.getElementById(id);
        if (el) el.classList.add('hidden');
    }

    function openFirstTimeSetupModal(payload) {
        document.getElementById('firstTimeTitle').textContent = `ยินดีต้อนรับสู่ ${payload.factoryName || payload.username}`;
        document.getElementById('firstTimeUsernameLabel').textContent = payload.username;
        document.getElementById('firstTimeSetupModal')?.classList.remove('hidden');
    }

    function openChangePasswordModal() {
        const s = getSession();
        if (!s) return;
        document.getElementById('cpUserSubtitle').textContent = `บัญชี: ${s.username} (${s.displayName || s.username})`;
        document.getElementById('cpErrorBox')?.classList.add('hidden');
        document.getElementById('changePasswordForm')?.reset();
        document.getElementById('changePasswordModal')?.classList.remove('hidden');
    }

    async function renderAdminUsersTable() {
        const tbody = document.getElementById('adminUsersTableBody');
        if (!tbody) return;
        const users = await loadAllUsersList();
        const localPresence = readLocalPresenceMap();
        tbody.innerHTML = users.map(u => {
            const pRec = { ...(localPresence[u.username] || {}), ...(onlineUsersMap[u.username] || {}), onlineStatus: (onlineUsersMap[u.username]?.onlineStatus ?? u.onlineStatus ?? localPresence[u.username]?.onlineStatus), lastSeenAt: (onlineUsersMap[u.username]?.lastSeenAt || u.lastSeenAt || localPresence[u.username]?.lastSeenAt) };
            const isOn = isUserConsideredOnline(pRec);
            const presenceHtml = isOn
                ? `<span class="stockms-online-pill"><span class="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span> ออนไลน์</span>`
                : `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 text-slate-500 text-[10px] font-bold">${pRec.lastSeenAt ? `ออฟไลน์ (${escapeHtml(pRec.lastSeenAt.slice(11, 16))})` : 'ออฟไลน์'}</span>`;
            return `
            <tr class="hover:bg-slate-50">
                <td class="px-3.5 py-2.5 font-extrabold text-slate-800">${escapeHtml(u.username)}</td>
                <td class="px-3.5 py-2.5 font-semibold">${escapeHtml(u.displayName || u.username)}</td>
                <td class="px-3.5 py-2.5">
                    <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${u.role === 'admin' ? 'bg-slate-800 text-white' : (u.role === 'manager' ? 'bg-purple-100 text-purple-800 border border-purple-200' : 'bg-blue-100 text-blue-700')}">${u.role === 'manager' ? 'manager (ดูอย่างเดียว)' : escapeHtml(u.role)}</span>
                </td>
                <td class="px-3.5 py-2.5">${presenceHtml}</td>
                <td class="px-3.5 py-2.5 text-[11px] text-slate-400">${u.updatedAt ? escapeHtml(u.updatedAt.slice(0, 16).replace('T', ' ')) : '-'}</td>
                <td class="px-3.5 py-2.5 text-center">
                    <div class="flex items-center justify-center gap-1.5 flex-wrap">
                        <button type="button" onclick="window.StockMSUI.openAdminEditUser('${escapeHtml(u.username)}')" class="px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 font-bold text-[11px]">
                            <i class="fas fa-user-edit mr-1"></i> แก้ไขข้อมูล
                        </button>
                        <button type="button" onclick="window.StockMSUI.promptAdminResetPwd('${escapeHtml(u.username)}')" class="px-2.5 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-200 font-bold text-[11px]">
                            <i class="fas fa-key mr-1"></i> ตั้งรหัสผ่านใหม่
                        </button>
                        ${u.role === 'factory' ? `<button type="button" onclick="window.StockMSAuth.switchAdminFactory('${escapeHtml(u.username)}'); window.StockMSUI.closeModal('adminUserManagerModal');" class="px-2.5 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 font-bold text-[11px]">ดูคลังนี้</button>` : ''}
                    </div>
                </td>
            </tr>
        `;
        }).join('');
    }

    async function openAdminEditUser(username) {
        if (!isAdminSession()) return;
        const users = await loadAllUsersList();
        const u = users.find(x => x.username === username);
        if (!u) return;

        const origEl = document.getElementById('adminEditOriginalUsername');
        const userEl = document.getElementById('adminNewUsername');
        const dispEl = document.getElementById('adminNewDisplayName');
        const pwdEl = document.getElementById('adminNewPassword');
        const pwdLbl = document.getElementById('adminNewPasswordLabel');
        const roleEl = document.getElementById('adminNewRole');
        const banner = document.getElementById('adminEditModeBanner');
        const bannerTarget = document.getElementById('adminEditBannerTarget');
        const submitBtn = document.getElementById('adminUserFormSubmitBtn');

        if (origEl) origEl.value = u.username;
        if (userEl) {
            userEl.value = u.username;
            userEl.readOnly = (u.username === 'admin');
            userEl.classList.toggle('bg-slate-100', u.username === 'admin');
        }
        if (dispEl) dispEl.value = u.displayName || u.username;
        if (roleEl) {
            roleEl.value = u.role || 'factory';
            roleEl.disabled = (u.username === 'admin');
        }

        // Pre-fill known seed password only if stored hash still matches initial seed
        const seedSpec = SEED_USERS_SPEC.find(sp => sp.username === u.username);
        const matchesSeed = !!(seedSpec && u.salt && hashPasswordWithSalt(seedSpec.plain, u.salt) === u.passwordHash);
        if (pwdEl) {
            pwdEl.required = false;
            pwdEl.value = matchesSeed ? seedSpec.plain : '';
            pwdEl.placeholder = matchesSeed ? 'แก้ไขหรือใช้รหัสเริ่มต้นนี้' : 'กรอกรหัสผ่านใหม่ (เว้นว่าง = คงเดิม)';
        }
        if (pwdLbl) pwdLbl.textContent = 'รหัสผ่าน (แก้หรือเว้นว่าง)';
        if (banner) banner.classList.remove('hidden');
        if (bannerTarget) bannerTarget.textContent = `${u.username} (${u.displayName || u.username})`;
        if (submitBtn) {
            submitBtn.className = 'w-full py-2 px-3 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-extrabold shadow flex items-center justify-center gap-1.5';
            submitBtn.innerHTML = '<i class="fas fa-save"></i> <span>บันทึกการแก้ไข</span>';
        }
        userEl?.focus();
    }

    function cancelAdminEditUser() {
        const origEl = document.getElementById('adminEditOriginalUsername');
        const userEl = document.getElementById('adminNewUsername');
        const pwdEl = document.getElementById('adminNewPassword');
        const pwdLbl = document.getElementById('adminNewPasswordLabel');
        const roleEl = document.getElementById('adminNewRole');
        const banner = document.getElementById('adminEditModeBanner');
        const submitBtn = document.getElementById('adminUserFormSubmitBtn');

        if (origEl) origEl.value = '';
        document.getElementById('adminAddUserForm')?.reset();
        if (userEl) {
            userEl.readOnly = false;
            userEl.classList.remove('bg-slate-100');
        }
        if (roleEl) roleEl.disabled = false;
        if (pwdEl) {
            pwdEl.required = true;
            pwdEl.placeholder = 'ตั้งรหัสผ่าน';
        }
        if (pwdLbl) pwdLbl.textContent = 'รหัสผ่านเริ่มต้น *';
        if (banner) banner.classList.add('hidden');
        if (submitBtn) {
            submitBtn.className = 'w-full py-2 px-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-extrabold shadow flex items-center justify-center gap-1.5';
            submitBtn.innerHTML = '<i class="fas fa-user-plus"></i> <span>เพิ่มผู้ใช้งาน</span>';
        }
    }

    async function promptAdminResetPwd(username) {
        if (!isAdminSession()) return;
        if (typeof Swal === 'undefined') return;
        const res = await Swal.fire({
            title: `ตั้งรหัสผ่านใหม่ให้ ${username}`,
            input: 'text',
            inputLabel: 'กรอกรหัสผ่านใหม่ (อย่างน้อย 4 ตัวอักษร)',
            inputPlaceholder: 'รหัสผ่านใหม่',
            showCancelButton: true,
            confirmButtonText: 'บันทึกรหัสผ่าน',
            cancelButtonText: 'ยกเลิก',
            inputValidator: (v) => (!v || v.length < 4) ? 'รหัสผ่านต้องมีอย่างน้อย 4 ตัวอักษร' : undefined
        });
        if (res.isConfirmed && res.value) {
            try {
                const resetRes = await adminCreateOrResetUser({ usernameRaw: username, password: res.value, isEdit: true });
                if (resetRes?.kickedSelf) {
                    closeModal('adminUserManagerModal');
                    await forceLogoutDueToPasswordChange(username, {
                        changedBy: username,
                        isSelf: true
                    });
                } else {
                    await renderAdminUsersTable();
                    Swal.fire('สำเร็จ!', `อัปเดตรหัสผ่านใหม่ของ ${username} เรียบร้อยแล้ว และระบบได้ออกจากระบบทุกหน้าจอที่ล็อกอินด้วยบัญชีนี้โดยอัตโนมัติ`, 'success');
                }
            } catch (err) {
                Swal.fire('ผิดพลาด', sanitizeCloudErrorMessage(err), 'error');
            }
        }
    }

    async function openAdminUserModal() {
        const s = getSession();
        if (!s || s.role !== 'admin') return;
        document.getElementById('adminUserManagerModal')?.classList.remove('hidden');
        await renderAdminUsersTable();
    }

    function formatCompactLitersAxis(v) {
        const num = Number(v);
        if (Math.abs(num) >= 1000000) return (num / 1000000).toFixed(2).replace(/\.?0+$/, '') + 'M';
        if (Math.abs(num) >= 1000) return Math.round(num / 1000).toLocaleString() + 'k';
        return Math.round(num).toLocaleString();
    }
    window.formatCompactLitersAxis = formatCompactLitersAxis;

    // Collision-free Smart Data Labels Plugin for Chart.js (works across index.html & dashboard.html)
    function createSmartDataLabelsPlugin(opts = {}) {
        return {
            id: opts.id || 'stockmsSmartDataLabels',
            afterDatasetsDraw(chart) {
                const { ctx, chartArea } = chart;
                if (!ctx || !chartArea) return;
                const placed = [];
                const mode = opts.mode || 'vertical-bar'; // 'vertical-bar' | 'horizontal-bar' | 'percent-bar' | 'doughnut' | 'stacked-top' | 'trend-mixed'
                const skipDatasets = Array.isArray(opts.skipDatasets) ? opts.skipDatasets : [];
                const avoidYValues = typeof opts.getAvoidYPixels === 'function' ? (opts.getAvoidYPixels(chart) || []) : [];

                const rectsOverlap = (a, b, pad = 2) => !(
                    a.x + a.w + pad < b.x ||
                    b.x + b.w + pad < a.x ||
                    a.y + a.h + pad < b.y ||
                    b.y + b.h + pad < a.y
                );

                const canPlace = (rect) => {
                    if (rect.x < chartArea.left - 4 || rect.x + rect.w > chartArea.right + 12) return false;
                    if (rect.y < chartArea.top - 14 || rect.y + rect.h > chartArea.bottom + 4) return false;
                    for (const p of placed) {
                        if (rectsOverlap(rect, p, 2)) return false;
                    }
                    return true;
                };

                const drawPillLabel = (text, cx, cy, bg, fg, align = 'center') => {
                    ctx.font = opts.font || '800 9.5px Sarabun, sans-serif';
                    const tw = ctx.measureText(text).width;
                    const padX = 4.5;
                    const h = 14;
                    const w = tw + padX * 2;
                    const x = align === 'left' ? cx : (align === 'right' ? cx - w : cx - w / 2);
                    const y = cy - h / 2;
                    const rect = { x, y, w, h };
                    if (!canPlace(rect)) return false;
                    placed.push(rect);

                    ctx.save();
                    ctx.fillStyle = bg;
                    ctx.beginPath();
                    const r = 4;
                    ctx.moveTo(x + r, y);
                    ctx.lineTo(x + w - r, y);
                    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
                    ctx.lineTo(x + w, y + h - r);
                    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
                    ctx.lineTo(x + r, y + h);
                    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
                    ctx.lineTo(x, y + r);
                    ctx.quadraticCurveTo(x, y, x + r, y);
                    ctx.closePath();
                    ctx.fill();

                    ctx.fillStyle = fg;
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(text, x + w / 2, y + h / 2 + 0.5);
                    ctx.restore();
                    return true;
                };

                ctx.save();
                if (mode === 'doughnut') {
                    const meta = chart.getDatasetMeta(0);
                    const ds = chart.data.datasets[0];
                    if (meta && !meta.hidden && ds) {
                        const total = (ds.data || []).reduce((s, v) => s + (Number(v) || 0), 0);
                        if (total > 0) {
                            meta.data.forEach((arc, i) => {
                                const val = Number(ds.data[i]) || 0;
                                const pct = (val / total) * 100;
                                if (pct < 3.5) return;
                                const pos = arc.tooltipPosition();
                                drawPillLabel(`${pct.toFixed(1)}%`, pos.x, pos.y, 'rgba(15, 23, 42, 0.78)', '#ffffff', 'center');
                            });
                        }
                    }
                    ctx.restore();
                    return;
                }

                if (mode === 'stacked-top') {
                    const labels = chart.data.labels || [];
                    const yScale = chart.scales.y;
                    if (!yScale) { ctx.restore(); return; }
                    const step = opts.noSkip ? 1 : (labels.length > 28 ? 2 : 1);
                    labels.forEach((_, idx) => {
                        if (idx % step !== 0) return;
                        let sumVol = 0;
                        let barX = null;
                        chart.data.datasets.forEach((ds, dsIdx) => {
                            if (String(ds.label || '').includes('Empty Space')) return;
                            const meta = chart.getDatasetMeta(dsIdx);
                            if (!meta || meta.hidden) return;
                            sumVol += Number(ds.data[idx]) || 0;
                            if (barX === null && meta.data?.[idx]) barX = meta.data[idx].x;
                        });
                        if (sumVol <= 0 || barX === null) return;
                        const topY = yScale.getPixelForValue(sumVol);
                        const txt = formatCompactLitersAxis(sumVol);
                        if (!drawPillLabel(txt, barX, Math.max(chartArea.top + 8, topY - 9), 'rgba(15, 23, 42, 0.80)', '#ffffff', 'center')) {
                            drawPillLabel(txt, barX, Math.min(chartArea.bottom - 10, topY + 11), 'rgba(15, 23, 42, 0.80)', '#ffffff', 'center');
                        }
                    });
                    ctx.restore();
                    return;
                }

                chart.data.datasets.forEach((ds, dsIdx) => {
                    if (skipDatasets.includes(dsIdx)) return;
                    const meta = chart.getDatasetMeta(dsIdx);
                    if (!meta || meta.hidden) return;

                    meta.data.forEach((el, idx) => {
                        const rawVal = Number(ds.data?.[idx]);
                        if (!isFinite(rawVal) || Math.abs(rawVal) < 0.01) return;

                        if (mode === 'horizontal-bar') {
                            const txt = `${formatCompactLitersAxis(rawVal)} L`;
                            const baseX = Math.min(el.x, el.base);
                            const tipX = Math.max(el.x, el.base);
                            const barW = tipX - baseX;
                            if (!drawPillLabel(txt, tipX + 4, el.y, 'rgba(255, 255, 255, 0.92)', dsIdx === 0 ? '#065f46' : '#1e40af', 'left')) {
                                if (barW > 46) {
                                    drawPillLabel(txt, tipX - 4, el.y, 'rgba(15, 23, 42, 0.78)', '#ffffff', 'right');
                                }
                            }
                        } else if (mode === 'percent-bar') {
                            const txt = `${Math.round(rawVal)}%`;
                            const topY = Math.min(el.y, el.base);
                            const botY = Math.max(el.y, el.base);
                            const barH = botY - topY;
                            const stagger = (dsIdx % 2 === 1) ? 13 : 0;
                            const candidates = barH >= 28
                                ? [topY + 11 + stagger, (topY + botY) / 2, topY - 9 - (stagger * 0.4)]
                                : [topY - 9 - stagger, topY - 21];
                            for (const cy of candidates) {
                                const inside = cy > topY && cy < botY;
                                if (drawPillLabel(txt, el.x, cy, inside ? 'rgba(15, 23, 42, 0.76)' : 'rgba(255, 255, 255, 0.92)', inside ? '#ffffff' : '#0f172a', 'center')) {
                                    break;
                                }
                            }
                        } else if (mode === 'trend-mixed') {
                            const totalPts = (ds.data || []).length;
                            const stride = opts.noSkip ? 1 : (totalPts > 18 ? Math.ceil(totalPts / 8) : (totalPts > 10 ? 2 : 1));
                            if (idx !== totalPts - 1 && idx % stride !== 0) return;
                            const txt = formatCompactLitersAxis(rawVal);
                            const candidates = ds.type === 'line'
                                ? [el.y - 11, el.y + 12]
                                : [el.y - 9, el.y + 10];
                            for (const cy of candidates) {
                                if (drawPillLabel(txt, el.x, cy, 'rgba(15, 23, 42, 0.78)', '#ffffff', 'center')) break;
                            }
                        } else {
                            // 'vertical-bar' (e.g. #adminCompareBarCanvas with Working Volume cap lines)
                            const txt = formatCompactLitersAxis(rawVal);
                            const topY = Math.min(el.y, el.base);
                            const botY = Math.max(el.y, el.base);
                            const barH = botY - topY;
                            const avoidY = avoidYValues[idx]?.[dsIdx];
                            const candidates = [];
                            if (barH >= 24) {
                                candidates.push({ cy: topY + Math.min(18, barH * 0.42), inside: true });
                                candidates.push({ cy: topY + barH * 0.65, inside: true });
                            }
                            candidates.push({ cy: topY - 10, inside: false });
                            candidates.push({ cy: topY - 23, inside: false });

                            for (const cand of candidates) {
                                if (avoidY !== undefined && Math.abs(cand.cy - avoidY) < 9 && barH >= 24) continue;
                                if (drawPillLabel(txt, el.x, cand.cy, cand.inside ? 'rgba(15, 23, 42, 0.76)' : 'rgba(255, 255, 255, 0.94)', cand.inside ? '#ffffff' : (dsIdx === 0 ? '#065f46' : '#1e40af'), 'center')) {
                                    break;
                                }
                            }
                        }
                    });
                });
                ctx.restore();
            }
        };
    }
    window.createSmartDataLabelsPlugin = createSmartDataLabelsPlugin;

    function setAdminTopRankMode(metric, period) {
        if (metric === 'prod' || metric === 'pack') adminTopRankMetric = metric;
        if (period === '30d' || period === 'all') adminTopRankPeriod = period;
        renderAdminTopRankSection(adminCompareCachedRows);
    }

    function setAdminInsightCategory(catId) {
        if (!isPrimaryAdminSession()) return;
        adminInsightCategoryFilter = ['ALL', 'policy', 'production', 'quality', 'fleet'].includes(catId) ? catId : 'ALL';
        renderAdminFactoryInsightsGrid(adminCompareCachedRows);
    }

    function renderAdminTopRankSection(rows) {
        const listEl = document.getElementById('adminTopRankList');
        const canvas = document.getElementById('adminTopRankCanvas');
        const periodLabel = adminTopRankPeriod === 'all' ? 'สะสม' : '30 วัน';
        const getProdVal = (a) => adminTopRankPeriod === 'all' ? (Number(a.prodTotal) || 0) : (Number(a.prod30d) || 0);
        const getPackVal = (a) => adminTopRankPeriod === 'all' ? (Number(a.packTotal) || 0) : (Number(a.pack30d) || 0);

        document.querySelectorAll('[data-toprank-metric]').forEach(btn => {
            const active = btn.getAttribute('data-toprank-metric') === adminTopRankMetric;
            btn.className = active
                ? `px-2.5 py-1 rounded-lg text-[11px] font-extrabold ${adminTopRankMetric === 'prod' ? 'bg-emerald-600' : 'bg-blue-600'} text-white`
                : 'px-2.5 py-1 rounded-lg text-[11px] font-bold text-slate-600';
        });
        document.querySelectorAll('[data-toprank-period]').forEach(btn => {
            const active = btn.getAttribute('data-toprank-period') === adminTopRankPeriod;
            btn.className = active
                ? 'px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-slate-800 text-white'
                : 'px-2.5 py-1 rounded-lg text-[11px] font-bold text-slate-600';
        });

        const activeRows = (Array.isArray(rows) ? rows : []).filter(r => hasFactoryData(r) && (getProdVal(r.analytics) > 0 || getPackVal(r.analytics) > 0));
        if (!activeRows.length) {
            if (adminTopRankChart) { adminTopRankChart.destroy(); adminTopRankChart = null; }
            if (listEl) listEl.innerHTML = `<div class="p-4 text-center text-xs text-slate-400">ยังไม่มีโรงงานที่มียอดผลิตหรือยอดบรรจุ (${periodLabel})</div>`;
            return;
        }

        const sorted = [...activeRows].sort((r1, r2) => {
            const p1 = adminTopRankMetric === 'pack' ? getPackVal(r1.analytics) : getProdVal(r1.analytics);
            const p2 = adminTopRankMetric === 'pack' ? getPackVal(r2.analytics) : getProdVal(r2.analytics);
            if (p2 !== p1) return p2 - p1;
            const s1 = adminTopRankMetric === 'pack' ? getProdVal(r1.analytics) : getPackVal(r1.analytics);
            const s2 = adminTopRankMetric === 'pack' ? getProdVal(r2.analytics) : getPackVal(r2.analytics);
            return s2 - s1;
        });

        const maxMetricVal = Math.max(1, ...sorted.map(r => adminTopRankMetric === 'pack' ? getPackVal(r.analytics) : getProdVal(r.analytics)));
        const totalProdSum = sorted.reduce((s, r) => s + getProdVal(r.analytics), 0);
        const totalPackSum = sorted.reduce((s, r) => s + getPackVal(r.analytics), 0);

        if (listEl) {
            listEl.innerHTML = sorted.map((r, i) => {
                const a = r.analytics;
                const pVal = getProdVal(a);
                const kVal = getPackVal(a);
                const primaryVal = adminTopRankMetric === 'pack' ? kVal : pVal;
                const share = adminTopRankMetric === 'pack'
                    ? (totalPackSum > 0 ? (kVal / totalPackSum) * 100 : 0)
                    : (totalProdSum > 0 ? (pVal / totalProdSum) * 100 : 0);
                const barW = Math.min(100, Math.round((primaryVal / maxMetricVal) * 100));
                const badgeCls = i === 0
                    ? 'bg-amber-400 text-amber-950'
                    : (i === 1 ? 'bg-slate-300 text-slate-800' : (i === 2 ? 'bg-orange-300 text-orange-950' : 'bg-slate-100 text-slate-600'));
                const barCls = adminTopRankMetric === 'pack' ? 'bg-blue-500' : 'bg-emerald-500';
                return `
                    <div class="p-2.5 rounded-xl border border-slate-200 bg-slate-50/70">
                        <div class="flex items-center justify-between gap-2 mb-1">
                            <div class="flex items-center gap-2 min-w-0">
                                <span class="w-6 h-6 rounded-lg ${badgeCls} text-[11px] font-black flex items-center justify-center flex-shrink-0">#${i + 1}</span>
                                <div class="min-w-0">
                                    <div class="text-xs font-extrabold text-slate-800 truncate">${escapeHtml(a.factoryName)}</div>
                                    <div class="text-[10px] text-slate-400">${escapeHtml(a.username.toUpperCase())} • สัดส่วน ${share.toFixed(1)}%</div>
                                </div>
                            </div>
                            <div class="text-right text-[10px] font-bold tabular-nums flex-shrink-0">
                                <div class="text-emerald-700">ผลิต (${periodLabel}): <b>${pVal.toLocaleString()} L</b></div>
                                <div class="text-blue-700">บรรจุ (${periodLabel}): <b>${kVal.toLocaleString()} L</b></div>
                            </div>
                        </div>
                        <div class="w-full h-1.5 bg-slate-200/80 rounded-full overflow-hidden">
                            <div class="h-full ${barCls} rounded-full transition-all" style="width:${barW}%"></div>
                        </div>
                    </div>
                `;
            }).join('');
        }

        if (canvas && typeof Chart !== 'undefined') {
            if (adminTopRankChart) adminTopRankChart.destroy();
            adminTopRankChart = new Chart(canvas.getContext('2d'), {
                type: 'bar',
                data: {
                    labels: sorted.map((r, i) => `#${i + 1} ${r.analytics.username.toUpperCase()}`),
                    datasets: [
                        { label: `ยอดผลิต (${periodLabel} L)`, data: sorted.map(r => getProdVal(r.analytics)), backgroundColor: '#10b981', borderRadius: 5, barPercentage: 0.78, categoryPercentage: 0.78, datalabels: { display: false } },
                        { label: `ยอดบรรจุ (${periodLabel} L)`, data: sorted.map(r => getPackVal(r.analytics)), backgroundColor: '#3b82f6', borderRadius: 5, barPercentage: 0.78, categoryPercentage: 0.78, datalabels: { display: false } }
                    ]
                },
                plugins: [createSmartDataLabelsPlugin({ id: 'stockmsTopRankLabels', mode: 'horizontal-bar' })],
                options: {
                    indexAxis: 'y',
                    responsive: true,
                    maintainAspectRatio: false,
                    layout: { padding: { right: 56, top: 4, bottom: 2 } },
                    interaction: { mode: 'index', intersect: false },
                    plugins: {
                        datalabels: { display: false },
                        legend: { position: 'bottom', labels: { usePointStyle: true, boxWidth: 10, font: { size: 10, family: 'Sarabun', weight: 'bold' } } },
                        tooltip: { callbacks: { label: (ctx) => `${ctx.dataset.label}: ${Number(ctx.parsed.x || 0).toLocaleString()} L` } }
                    },
                    scales: {
                        x: { beginAtZero: true, grace: '22%', grid: { color: 'rgba(148,163,184,0.18)' }, ticks: { font: { size: 10, family: 'Sarabun' }, callback: formatCompactLitersAxis } },
                        y: { grid: { display: false }, ticks: { font: { size: 10, family: 'Sarabun', weight: 'bold' } } }
                    }
                }
            });
        }
    }

    function renderAdminExtraVisuals(rows) {
        const activeRows = (Array.isArray(rows) ? rows : []).filter(hasFactoryData);
        const policyCanvas = document.getElementById('adminPolicyMetricsCanvas');
        if (policyCanvas && typeof Chart !== 'undefined') {
            if (adminPolicyMetricsChart) { adminPolicyMetricsChart.destroy(); adminPolicyMetricsChart = null; }
            if (activeRows.length > 0) {
                const policy95LinePlugin = {
                    id: 'stockmsPolicy95Line',
                    afterDatasetsDraw(chart) {
                        const yScale = chart.scales.y;
                        const { left, right } = chart.chartArea || {};
                        if (!yScale || left === undefined) return;
                        const y95 = yScale.getPixelForValue(95);
                        const { ctx } = chart;
                        ctx.save();
                        ctx.strokeStyle = '#e11d48';
                        ctx.lineWidth = 1.6;
                        ctx.setLineDash([5, 4]);
                        ctx.beginPath();
                        ctx.moveTo(left, y95);
                        ctx.lineTo(right, y95);
                        ctx.stroke();
                        ctx.restore();
                    }
                };
                adminPolicyMetricsChart = new Chart(policyCanvas.getContext('2d'), {
                    type: 'bar',
                    data: {
                        labels: activeRows.map(r => r.analytics.username.toUpperCase()),
                        datasets: [
                            { label: '% คงคลังเทียบความจุ', data: activeRows.map(r => Math.min(115, Number(r.analytics.utilizationPct || 0))), backgroundColor: '#6366f1', borderRadius: 5, datalabels: { display: false } },
                            { label: '% 70° บ่มครบ 14 วัน', data: activeRows.map(r => r.analytics.v70 > 0 ? Number(((r.analytics.ready70 / r.analytics.v70) * 100).toFixed(1)) : 0), backgroundColor: '#10b981', borderRadius: 5, datalabels: { display: false } },
                            { label: '% QC ผ่านเกณฑ์', data: activeRows.map(r => Number(r.analytics.qcPassRate || 0)), backgroundColor: '#f59e0b', borderRadius: 5, datalabels: { display: false } }
                        ]
                    },
                    plugins: [policy95LinePlugin, createSmartDataLabelsPlugin({ id: 'stockmsPolicyLabels', mode: 'percent-bar', font: '800 8.5px Sarabun, sans-serif' })],
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        layout: { padding: { top: 14, right: 6, left: 4 } },
                        interaction: { mode: 'index', intersect: false },
                        plugins: {
                            datalabels: { display: false },
                            legend: { position: 'bottom', labels: { usePointStyle: true, boxWidth: 10, font: { size: 10, family: 'Sarabun', weight: 'bold' } } },
                            tooltip: { callbacks: { label: (ctx) => `${ctx.dataset.label}: ${Number(ctx.parsed.y || 0).toFixed(1)}%` } }
                        },
                        scales: {
                            x: { grid: { display: false }, ticks: { font: { size: 10, family: 'Sarabun', weight: 'bold' } } },
                            y: { beginAtZero: true, max: 118, grid: { color: 'rgba(148,163,184,0.18)' }, ticks: { stepSize: 20, font: { size: 10, family: 'Sarabun' }, callback: (v) => `${v}%` } }
                        }
                    }
                });
            }
        }

        const mixCanvas = document.getElementById('adminDegreeMixCanvas');
        const mixLegend = document.getElementById('adminDegreeMixLegend');
        const v35 = activeRows.reduce((s, r) => s + (Number(r.analytics.v35) || 0), 0);
        const v30 = activeRows.reduce((s, r) => s + (Number(r.analytics.v30) || 0), 0);
        const v28 = activeRows.reduce((s, r) => s + (Number(r.analytics.v28) || 0), 0);
        const vLowOther = activeRows.reduce((s, r) => s + (Number(r.analytics.vLowOther) || 0), 0);
        const vCustomOther = Math.max(0, vLowOther - (v35 + v30 + v28));
        const degSums = [
            { label: '70°', val: activeRows.reduce((s, r) => s + (Number(r.analytics.v70) || 0), 0), color: '#10b981' },
            { label: '40°', val: activeRows.reduce((s, r) => s + (Number(r.analytics.v40) || 0), 0), color: '#3b82f6' },
            { label: '35°', val: v35, color: '#8b5cf6' },
            { label: '30°', val: v30, color: '#f59e0b' },
            { label: '28°', val: v28, color: '#ec4899' },
            { label: 'อื่นๆ', val: vCustomOther, color: '#06b6d4' }
        ].filter(d => d.val > 0);
        const totalDegVol = degSums.reduce((s, d) => s + d.val, 0);
        if (mixLegend) {
            mixLegend.innerHTML = degSums.length
                ? degSums.map(d => {
                    const pct = totalDegVol > 0 ? ((d.val / totalDegVol) * 100).toFixed(1) : '0.0';
                    return `<div class="px-2 py-1 rounded-lg bg-white border border-slate-200 flex items-center justify-between gap-1"><span class="inline-flex items-center gap-1"><span class="w-2 h-2 rounded-full" style="background:${d.color}"></span>${d.label}</span><span class="tabular-nums text-slate-700">${pct}% (${formatCompactLitersAxis(d.val)})</span></div>`;
                }).join('')
                : '<div class="col-span-full text-center text-[11px] text-slate-400 py-2">ยังไม่มีข้อมูลปริมาตรคงคลัง</div>';
        }
        if (mixCanvas && typeof Chart !== 'undefined') {
            if (adminDegreeMixChart) { adminDegreeMixChart.destroy(); adminDegreeMixChart = null; }
            if (degSums.length > 0 && totalDegVol > 0) {
                adminDegreeMixChart = new Chart(mixCanvas.getContext('2d'), {
                    type: 'doughnut',
                    data: {
                        labels: degSums.map(d => `${d.label} (L)`),
                        datasets: [{
                            data: degSums.map(d => d.val),
                            backgroundColor: degSums.map(d => d.color),
                            borderWidth: 2,
                            borderColor: '#ffffff',
                            datalabels: { display: false }
                        }]
                    },
                    plugins: [createSmartDataLabelsPlugin({ id: 'stockmsDegreeMixLabels', mode: 'doughnut' })],
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        cutout: '58%',
                        plugins: {
                            datalabels: { display: false },
                            legend: { display: false },
                            tooltip: {
                                callbacks: {
                                    label: (ctx) => {
                                        const v = Number(ctx.parsed || 0);
                                        const p = totalDegVol > 0 ? ((v / totalDegVol) * 100).toFixed(1) : '0.0';
                                        return `${ctx.label}: ${v.toLocaleString()} L (${p}%)`;
                                    }
                                }
                            }
                        }
                    }
                });
            }
        }
    }

    function renderAdminFactoryInsightsGrid(rows) {
        const gridEl = document.getElementById('adminFactoryInsightsGrid');
        if (!gridEl) return;
        if (!isPrimaryAdminSession()) {
            gridEl.innerHTML = '';
            return;
        }

        document.querySelectorAll('[data-insight-cat]').forEach(btn => {
            const active = btn.getAttribute('data-insight-cat') === adminInsightCategoryFilter;
            btn.className = active
                ? 'px-3 py-1.5 rounded-xl bg-slate-800 text-white text-[11px] font-extrabold'
                : 'px-3 py-1.5 rounded-xl bg-slate-100 text-slate-600 text-[11px] font-bold hover:bg-slate-200';
        });

        const activeRows = (Array.isArray(rows) ? rows : []).filter(hasFactoryData);
        if (!activeRows.length) {
            gridEl.innerHTML = '<div class="col-span-full p-6 text-center text-xs text-slate-400 rounded-2xl border border-dashed border-slate-200">ยังไม่มีโรงงานที่มีข้อมูลสำหรับวิเคราะห์</div>';
            return;
        }

        const iconForLevel = (lvl) => lvl === 'critical' ? 'fa-exclamation-circle text-rose-600'
            : (lvl === 'warn' ? 'fa-exclamation-triangle text-amber-600'
                : (lvl === 'ok' ? 'fa-check-circle text-emerald-600' : 'fa-info-circle text-blue-600'));

        gridEl.innerHTML = activeRows.map(r => {
            const a = r.analytics;
            const ins = r.insight;
            const rk = r.rank || {};
            const free70 = Number(a.freeCap70 !== undefined ? a.freeCap70 : Math.max(0, (a.cap70 || 0) - a.v70));
            const free40 = Number(a.freeCap40 !== undefined ? a.freeCap40 : Math.max(0, (a.cap40 || 0) - (a.v40 + a.vLowOther)));
            const borderCls = ins.riskLevel === 'critical'
                ? 'border-rose-300 dark:border-rose-800 bg-rose-50/40 dark:bg-rose-950/20'
                : (ins.riskLevel === 'watch'
                    ? 'border-amber-300 dark:border-amber-800 bg-amber-50/40 dark:bg-amber-950/20'
                    : 'border-emerald-300 dark:border-emerald-800 bg-emerald-50/40 dark:bg-emerald-950/20');
            const tagCls = ins.riskLevel === 'critical'
                ? 'bg-rose-600 text-white'
                : (ins.riskLevel === 'watch' ? 'bg-amber-500 text-white' : 'bg-emerald-600 text-white');
            const tagText = ins.riskLevel === 'critical' ? 'ต่ำกว่า 95% / เร่งด่วน' : (ins.riskLevel === 'watch' ? 'ติดตามเป้า 95%' : 'ผ่านเกณฑ์ ≥95%');

            const cats = Array.isArray(ins.categories) && ins.categories.length
                ? ins.categories.filter(c => adminInsightCategoryFilter === 'ALL' || c.id === adminInsightCategoryFilter)
                : [{ id: 'policy', label: 'บทสรุปวิเคราะห์', icon: 'fa-clipboard-list', badgeCls: 'bg-slate-100 text-slate-700 border-slate-200', items: ins.recommendations || [] }];

            const categorizedHtml = cats.map(cat => {
                const itemsHtml = (cat.items || []).map(rec => `
                    <li class="flex items-start gap-2 text-xs leading-relaxed text-slate-700 dark:text-slate-200">
                        <i class="fas ${iconForLevel(rec.level)} mt-1 flex-shrink-0"></i>
                        <span class="break-words">${escapeHtml(rec.text)}</span>
                    </li>
                `).join('');
                return `
                    <div class="p-2.5 rounded-xl bg-white/85 border border-slate-200/80 space-y-1.5">
                        <div class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-lg border text-[10px] font-extrabold ${cat.badgeCls || 'bg-slate-50 text-slate-700 border-slate-200'}">
                            <i class="fas ${cat.icon || 'fa-layer-group'}"></i>
                            <span>${escapeHtml(cat.label)}</span>
                        </div>
                        <ul class="space-y-1.5">${itemsHtml}</ul>
                    </div>
                `;
            }).join('');

            return `
                <div class="p-3.5 sm:p-4 rounded-2xl border ${borderCls} flex flex-col justify-between gap-2.5">
                    <div>
                        <div class="flex flex-wrap justify-between items-start gap-2 mb-2">
                            <div class="min-w-0">
                                <div class="font-black text-sm text-slate-800 dark:text-white break-words">${escapeHtml(a.factoryName)} <span class="text-xs font-semibold text-slate-400">(${escapeHtml(a.username)})</span></div>
                                <div class="text-[11px] font-bold text-slate-600 dark:text-slate-300 leading-snug mt-0.5">${escapeHtml(ins.headline)}</div>
                            </div>
                            <div class="flex flex-wrap items-center gap-1">
                                ${a.initialized ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200">ผลิต #${rk.prodRank30d || '-'}</span><span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-blue-100 text-blue-800 border border-blue-200">บรรจุ #${rk.packRank30d || '-'}</span>` : ''}
                                <span class="px-2.5 py-0.5 rounded-full text-[10px] font-extrabold whitespace-nowrap ${tagCls}">${tagText}</span>
                            </div>
                        </div>
                        <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5 mb-2.5 text-[10px] font-bold">
                            <div class="px-2 py-1.5 rounded-xl bg-white/80 border border-emerald-200 text-emerald-800 tabular-nums">ว่าง 70°: <b>${free70.toLocaleString()} L</b></div>
                            <div class="px-2 py-1.5 rounded-xl bg-white/80 border border-blue-200 text-blue-800 tabular-nums">ว่าง 40°: <b>${free40.toLocaleString()} L</b></div>
                            <div class="px-2 py-1.5 rounded-xl bg-white/80 border border-teal-200 text-teal-800 tabular-nums">ผลิต30วัน: <b>${(a.prod30d || 0).toLocaleString()} L</b></div>
                            <div class="px-2 py-1.5 rounded-xl bg-white/80 border border-indigo-200 text-indigo-800 tabular-nums">บรรจุ30วัน: <b>${(a.pack30d || 0).toLocaleString()} L</b></div>
                        </div>
                        <div class="space-y-2 mt-2">${categorizedHtml}</div>
                    </div>
                    <div class="pt-2 border-t border-slate-200/70 dark:border-slate-700/70 flex flex-wrap justify-between items-center gap-2 text-[11px] text-slate-500">
                        <span>รายการ: <b>${a.txCount}</b> • QC ค้าง&gt;24ชม.: <b>${a.pendingQc24hCount || 0} ถัง</b></span>
                        <button type="button" onclick="window.StockMSAuth.switchAdminFactory('${escapeHtml(a.username)}'); window.StockMSUI.closeModal('adminCompareModal');" class="font-extrabold text-blue-600 hover:underline whitespace-nowrap">สลับดูคลังนี้ →</button>
                    </div>
                </div>
            `;
        }).join('');
    }

    // =========================================================================
    // FILTER PAPER UI CONTROLLER & PREVENTIVE ALERT BADGES
    // =========================================================================
    let fpActiveTab = 'replace';
    let fpSettingsDraftMachines = null;

    function toLocalDatetimeInputValue(dateObj) {
        const d = dateObj instanceof Date ? dateObj : new Date();
        const pad = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function refreshFilterPaperBadges() {
        const fId = getActiveFactoryId();
        if (!fId) return;
        const m = StockMSFilterPaperEngine.computeMetrics();
        const totalAlerts = Number(m.alertCount) || 0;
        const hasCritical = m.lowStockCount > 0 || m.preventiveDueMachines.some(x => x.preventiveStatus === 'due');

        ['navFilterPaperBadge', 'kmFilterPaperBadge'].forEach(id => {
            const el = document.getElementById(id);
            if (!el) return;
            el.textContent = totalAlerts > 99 ? '99+' : String(totalAlerts);
            el.classList.toggle('hidden', totalAlerts <= 0);
            el.classList.toggle('bg-rose-600', hasCritical);
            el.classList.toggle('bg-amber-500', !hasCritical);
        });

        const navBtn = document.getElementById('navBtnFilterPaperAlert');
        if (navBtn) {
            navBtn.classList.toggle('bg-rose-50', totalAlerts > 0 && hasCritical);
            navBtn.classList.toggle('border-rose-300', totalAlerts > 0 && hasCritical);
            navBtn.classList.toggle('text-rose-800', totalAlerts > 0 && hasCritical);
            navBtn.classList.toggle('bg-amber-50', totalAlerts > 0 && !hasCritical);
            navBtn.classList.toggle('border-amber-300', totalAlerts > 0 && !hasCritical);
            navBtn.classList.toggle('bg-cyan-50', totalAlerts <= 0);
            navBtn.classList.toggle('border-cyan-300/90', totalAlerts <= 0);
            navBtn.classList.toggle('text-cyan-800', totalAlerts <= 0);
        }

        const mainBadge = document.getElementById('navMainFilterPaperBadge');
        if (mainBadge) {
            mainBadge.textContent = totalAlerts > 0 ? String(totalAlerts) : '';
            mainBadge.classList.toggle('hidden', totalAlerts <= 0);
        }
        const feSideBadge = document.getElementById('feSidebarFilterPaperBadge');
        if (feSideBadge) {
            feSideBadge.textContent = totalAlerts > 0 ? (totalAlerts > 99 ? '99+' : String(totalAlerts)) : '';
            feSideBadge.classList.toggle('hidden', totalAlerts <= 0);
            feSideBadge.classList.toggle('bg-rose-600', hasCritical);
            feSideBadge.classList.toggle('bg-amber-500', !hasCritical);
        }
        if (typeof window.renderFilterPaperPlanningCard === 'function') {
            try { window.renderFilterPaperPlanningCard(); } catch (e) { }
        }
        if (typeof window.refreshFrontendFilterPaperUI === 'function') {
            try { window.refreshFrontendFilterPaperUI(); } catch (e) { }
        }
    }

    function switchFilterPaperTab(tab) {
        fpActiveTab = (tab === 'stock' || tab === 'settings') ? tab : 'replace';
        const btnMap = {
            replace: document.getElementById('fpTabBtnReplace'),
            stock: document.getElementById('fpTabBtnStock'),
            settings: document.getElementById('fpTabBtnSettings')
        };
        const paneMap = {
            replace: document.getElementById('fpPaneReplace'),
            stock: document.getElementById('fpPaneStock'),
            settings: document.getElementById('fpPaneSettings')
        };
        Object.keys(btnMap).forEach(k => {
            const active = k === fpActiveTab;
            if (btnMap[k]) {
                btnMap[k].className = active
                    ? 'px-3.5 py-2 rounded-xl bg-cyan-600 text-white text-xs font-extrabold shadow-xs flex items-center gap-1.5'
                    : 'px-3.5 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold flex items-center gap-1.5';
            }
            if (paneMap[k]) paneMap[k].classList.toggle('hidden', !active);
        });
        renderFilterPaperModal();
    }

    function openFilterPaperModal(initialTab) {
        if (!getSession()) return;
        const modal = document.getElementById('filterPaperModal');
        if (!modal) return;
        modal.classList.remove('hidden');
        bringModalToFront('filterPaperModal');
        const m = StockMSFilterPaperEngine.computeMetrics();
        fpSettingsDraftMachines = JSON.parse(JSON.stringify(m.data.machines));
        if (initialTab) {
            switchFilterPaperTab(initialTab);
        } else {
            renderFilterPaperModal();
        }
        const dateInp = document.getElementById('fpReplaceDate');
        if (dateInp && !dateInp.value) dateInp.value = toLocalDatetimeInputValue(new Date());
    }

    function buildFpSkuOptionsHtml(items, selectedId) {
        if (!items.length) return '<option value="">-- กรุณาเพิ่มสต็อกกระดาษกรองในแท็บ 2 ก่อน --</option>';
        return items.map(it => {
            const label = `${it.brand} • ${it.model} (คงเหลือ ${it.stockQty.toLocaleString()} แผ่น • ${it.unitPrice.toLocaleString()} บ./แผ่น)`;
            return `<option value="${escapeHtml(it.id)}" ${it.id === selectedId ? 'selected' : ''}>${escapeHtml(label)}</option>`;
        }).join('');
    }

    function addFilterPaperReplaceRow(defaultItemId, defaultQty) {
        const container = document.getElementById('fpReplaceRows');
        if (!container) return;
        const m = StockMSFilterPaperEngine.computeMetrics();
        const selId = defaultItemId || (m.items[0]?.id || '');
        const qtyVal = Math.max(1, Math.round(Number(defaultQty) || 20));
        const row = document.createElement('div');
        row.className = 'fp-replace-row flex items-center gap-2 p-2 rounded-xl bg-white border border-slate-200';
        row.innerHTML = `
            <select class="fp-row-item flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-xs font-bold text-slate-800 outline-none" onchange="window.StockMSUI.updateFilterPaperReplacePreview()">
                ${buildFpSkuOptionsHtml(m.items, selId)}
            </select>
            <input type="number" min="1" step="1" value="${qtyVal}" oninput="window.StockMSUI.updateFilterPaperReplacePreview()" class="fp-row-qty w-20 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-extrabold text-right outline-none" placeholder="แผ่น">
            <span class="text-[10px] font-bold text-slate-500">แผ่น</span>
            <button type="button" onclick="window.StockMSUI.removeFilterPaperReplaceRow(this)" class="w-7 h-7 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-600 text-xs flex items-center justify-center flex-shrink-0" title="ลบแถว"><i class="fas fa-times"></i></button>
        `;
        container.appendChild(row);
        updateFilterPaperReplacePreview();
    }

    function removeFilterPaperReplaceRow(btn) {
        const container = document.getElementById('fpReplaceRows');
        if (!container) return;
        if (container.querySelectorAll('.fp-replace-row').length <= 1) return;
        btn.closest('.fp-replace-row')?.remove();
        updateFilterPaperReplacePreview();
    }

    function updateFilterPaperReplacePreview() {
        const previewEl = document.getElementById('fpReplaceLivePreview');
        if (!previewEl) return;
        const m = StockMSFilterPaperEngine.computeMetrics();
        const itemMap = new Map(m.items.map(it => [it.id, it]));
        const vol = Math.max(0, Number(document.getElementById('fpReplaceVolume')?.value) || 0);
        let sheets = 0;
        let cost = 0;
        let stockWarn = [];
        document.querySelectorAll('#fpReplaceRows .fp-replace-row').forEach(row => {
            const id = row.querySelector('.fp-row-item')?.value || '';
            const qty = Math.max(0, Math.round(Number(row.querySelector('.fp-row-qty')?.value) || 0));
            const sku = itemMap.get(id);
            sheets += qty;
            if (sku) {
                cost += qty * sku.unitPrice;
                if (qty > sku.stockQty) stockWarn.push(`${sku.brand} ${sku.model} ขาด ${(qty - sku.stockQty).toLocaleString()} แผ่น`);
            }
        });
        const rate = sheets > 0 ? (vol / sheets) : 0;
        const costPerL = vol > 0 ? (cost / vol) : 0;
        previewEl.innerHTML = `
            <div class="flex flex-wrap items-center justify-between gap-2">
                <span>รวมใช้: <b>${sheets.toLocaleString()}</b> แผ่น • ต้นทุน <b>${cost.toLocaleString(undefined, { maximumFractionDigits: 2 })}</b> บาท</span>
                <span class="px-2 py-0.5 rounded-lg bg-cyan-600 text-white text-[11px] font-black">คาดการณ์ ${rate.toLocaleString(undefined, { maximumFractionDigits: 2 })} ลิตร/แผ่น</span>
            </div>
            <div class="text-[10px] mt-1 ${stockWarn.length ? 'text-rose-700 font-extrabold' : 'text-cyan-700'}">
                ${stockWarn.length ? '⚠️ สต็อกไม่พอ: ' + escapeHtml(stockWarn.join(', ')) : `ต้นทุนกรอง ${costPerL.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 })} บาท/ลิตร (ตัดสต็อกอัตโนมัติทันทีที่กดบันทึก)`}
            </div>
        `;
    }

    function onFilterPaperMachineChange() {
        const m = StockMSFilterPaperEngine.computeMetrics();
        const sel = document.getElementById('fpReplaceMachineSelect');
        if (!sel) return;
        const machine = m.machines.find(x => x.id === sel.value) || m.machines[0];
        if (!machine) return;

        const progBox = document.getElementById('fpMachineProgressBox');
        if (progBox) {
            const statusPill = machine.preventiveStatus === 'due'
                ? '<span class="px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 font-extrabold text-[10px]">ถึงกำหนดเปลี่ยน Preventive!</span>'
                : (machine.preventiveStatus === 'warn'
                    ? '<span class="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 font-extrabold text-[10px]">ใกล้ถึงรอบเปลี่ยน</span>'
                    : '<span class="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 font-extrabold text-[10px]">ปกติ</span>');
            const barColor = machine.preventiveStatus === 'due' ? 'bg-rose-500' : (machine.preventiveStatus === 'warn' ? 'bg-amber-500' : 'bg-cyan-600');
            progBox.innerHTML = `
                <div class="flex flex-wrap justify-between items-center gap-1.5 mb-1">
                    <span class="font-extrabold text-slate-700">สะสมหลังเปลี่ยนล่าสุด: <b>${machine.volumeSinceLastChange.toLocaleString()} L</b>${machine.targetCycleVolume > 0 ? ` / ${machine.targetCycleVolume.toLocaleString()} L (${machine.usagePct}%)` : ''}</span>
                    ${statusPill}
                </div>
                <div class="w-full h-1.5 rounded-full bg-slate-100 overflow-hidden">
                    <div class="h-full ${barColor} rounded-full transition-all" style="width:${Math.min(100, machine.usagePct || (machine.volumeSinceLastChange > 0 ? 20 : 0))}%"></div>
                </div>
                <div class="text-[10px] text-slate-500 mt-1">ตั้งค่ามาตรฐานเครื่อง: <b>${machine.sheetsPerChange} แผ่น/รอบ</b>${machine.benchmarkRate > 0 ? ` • อัตราอ้างอิงเดิม <b>${machine.benchmarkRate.toLocaleString()} L/แผ่น</b>` : ' • ยังไม่มีอัตรารอบก่อน'}</div>
            `;
        }

        const volInp = document.getElementById('fpReplaceVolume');
        const autoHint = document.getElementById('fpAutoVolHint');
        if (volInp && (!volInp.dataset.userEdited || volInp.value === '' || volInp.dataset.machineId !== machine.id)) {
            volInp.value = machine.volumeSinceLastChange > 0 ? String(machine.volumeSinceLastChange) : '';
            volInp.dataset.machineId = machine.id;
        }
        if (autoHint) {
            autoHint.textContent = machine.volumeSinceLastChange > 0
                ? `(ดึงอัตโนมัติ ${machine.volumeSinceLastChange.toLocaleString()} L)`
                : '(ไม่มียอด BLEND_IN ใหม่ — กรอกเองได้)';
        }

        const rowsWrap = document.getElementById('fpReplaceRows');
        if (rowsWrap) {
            rowsWrap.innerHTML = '';
            if (machine.recipe && machine.recipe.length > 0) {
                machine.recipe.forEach(r => addFilterPaperReplaceRow(r.itemId, r.qty));
            } else {
                addFilterPaperReplaceRow(m.items[0]?.id || '', machine.sheetsPerChange || 40);
            }
        }
        updateFilterPaperReplacePreview();
    }

    async function submitFilterPaperReplace() {
        const machineId = document.getElementById('fpReplaceMachineSelect')?.value;
        const dateVal = document.getElementById('fpReplaceDate')?.value;
        const now = new Date();
        const nowHm = toLocalDatetimeInputValue(now);
        const changedAtIso = (!dateVal || dateVal.slice(0, 16) === nowHm)
            ? now.toISOString()
            : new Date(dateVal).toISOString();
        const volVal = document.getElementById('fpReplaceVolume')?.value;
        const noteVal = document.getElementById('fpReplaceNote')?.value || '';
        const itemsUsed = [];
        document.querySelectorAll('#fpReplaceRows .fp-replace-row').forEach(row => {
            const itemId = row.querySelector('.fp-row-item')?.value;
            const qty = Number(row.querySelector('.fp-row-qty')?.value) || 0;
            if (itemId && qty > 0) itemsUsed.push({ itemId, qty });
        });
        try {
            const res = await StockMSFilterPaperEngine.replaceCycle({
                machineId,
                changedAt: changedAtIso,
                filteredVolume: Number(volVal) || 0,
                itemsUsed,
                note: noteVal
            });
            const volInp = document.getElementById('fpReplaceVolume');
            if (volInp) {
                delete volInp.dataset.userEdited;
                volInp.value = '';
            }
            const noteEl = document.getElementById('fpReplaceNote');
            if (noteEl) noteEl.value = '';
            const dateInp = document.getElementById('fpReplaceDate');
            if (dateInp) dateInp.value = toLocalDatetimeInputValue(new Date());
            renderFilterPaperModal();
            if (typeof Swal !== 'undefined') {
                const deltaText = res.rateDeltaPct !== null
                    ? `<br><span class="text-xs text-slate-600">เทียบกับรอบก่อนหน้า (${res.prevRate.toLocaleString()} L/แผ่น): <b>${res.rateDeltaPct >= 0 ? '+' : ''}${res.rateDeltaPct}%</b></span>`
                    : '';
                Swal.fire({
                    icon: 'success',
                    title: 'บันทึกเปลี่ยนกระดาษกรองสำเร็จ!',
                    html: `ตัดสต็อก <b>${res.record.totalSheets.toLocaleString()} แผ่น</b> เรียบร้อย<br>อัตราการใช้รอบนี้: <b class="text-cyan-700">${res.record.rateLitersPerSheet.toLocaleString()} ลิตร/แผ่น</b>${deltaText}`,
                    confirmButtonText: 'ตกลง'
                });
            }
        } catch (err) {
            if (typeof Swal !== 'undefined') Swal.fire('ไม่สามารถบันทึกได้', err.message, 'error');
        }
    }

    async function deleteFilterPaperCycle(cycleId) {
        try {
            await StockMSFilterPaperEngine.deleteCycle(cycleId);
            renderFilterPaperModal();
        } catch (err) {
            if (typeof Swal !== 'undefined') Swal.fire('ผิดพลาด', err.message, 'error');
        }
    }

    function editFilterPaperItem(itemId) {
        const m = StockMSFilterPaperEngine.computeMetrics();
        const it = m.items.find(x => x.id === itemId);
        if (!it) return;
        document.getElementById('fpItemId').value = it.id;
        document.getElementById('fpItemBrand').value = it.brand;
        document.getElementById('fpItemModel').value = it.model;
        document.getElementById('fpItemPrice').value = it.unitPrice;
        document.getElementById('fpItemQty').value = it.stockQty;
        document.getElementById('fpItemMinStock').value = it.minStock;
        document.getElementById('fpItemFormTitle').innerHTML = `<i class="fas fa-edit text-amber-600 mr-1.5"></i> แก้ไขรายการ: ${escapeHtml(it.brand)} ${escapeHtml(it.model)}`;
        switchFilterPaperTab('stock');
    }

    function resetFilterPaperItemForm() {
        const form = document.getElementById('fpItemForm');
        if (form) form.reset();
        const idEl = document.getElementById('fpItemId');
        if (idEl) idEl.value = '';
        const minEl = document.getElementById('fpItemMinStock');
        if (minEl) minEl.value = '80';
        const tEl = document.getElementById('fpItemFormTitle');
        if (tEl) tEl.innerHTML = '<i class="fas fa-plus-circle text-emerald-600 mr-1.5"></i> เพิ่ม / แก้ไขสต็อกกระดาษกรอง';
    }

    async function submitFilterPaperItem() {
        try {
            await StockMSFilterPaperEngine.upsertItem({
                id: document.getElementById('fpItemId')?.value || '',
                brand: document.getElementById('fpItemBrand')?.value || '',
                model: document.getElementById('fpItemModel')?.value || '',
                unitPrice: document.getElementById('fpItemPrice')?.value || 0,
                stockQty: document.getElementById('fpItemQty')?.value || 0,
                minStock: document.getElementById('fpItemMinStock')?.value || 0
            });
            resetFilterPaperItemForm();
            renderFilterPaperModal();
        } catch (err) {
            if (typeof Swal !== 'undefined') Swal.fire('บันทึกไม่สำเร็จ', err.message, 'error');
        }
    }

    async function promptAdjustFilterPaperStock(itemId) {
        if (typeof Swal === 'undefined') return;
        const m = StockMSFilterPaperEngine.computeMetrics();
        const it = m.items.find(x => x.id === itemId);
        if (!it) return;
        const { value: qtyStr } = await Swal.fire({
            title: `รับเข้าสต็อก: ${it.brand} ${it.model}`,
            input: 'number',
            inputLabel: `คงเหลือปัจจุบัน ${it.stockQty.toLocaleString()} แผ่น (กรอกจำนวนรับเพิ่ม เช่น 200 หรือค่าติดลบเพื่อปรับลด)`,
            inputValue: 100,
            showCancelButton: true,
            confirmButtonText: 'บันทึกยอด',
            cancelButtonText: 'ยกเลิก'
        });
        if (!qtyStr) return;
        try {
            await StockMSFilterPaperEngine.adjustStock(itemId, Number(qtyStr));
            renderFilterPaperModal();
        } catch (err) {
            Swal.fire('ผิดพลาด', err.message, 'error');
        }
    }

    async function deleteFilterPaperItem(itemId) {
        try {
            await StockMSFilterPaperEngine.deleteItem(itemId);
            renderFilterPaperModal();
        } catch (err) {
            if (typeof Swal !== 'undefined') Swal.fire('ผิดพลาด', err.message, 'error');
        }
    }

    function syncDraftMachinesFromDom() {
        const cards = document.querySelectorAll('#fpMachinesConfigList .fp-machine-card');
        if (!cards.length) return;
        fpSettingsDraftMachines = Array.from(cards).map((card, idx) => {
            const recipe = [];
            card.querySelectorAll('.fp-machine-recipe-row').forEach(r => {
                const itemId = r.querySelector('.fp-rec-item')?.value;
                const qty = Math.round(Number(r.querySelector('.fp-rec-qty')?.value) || 0);
                if (itemId && qty > 0) recipe.push({ itemId, qty });
            });
            return {
                id: card.dataset.machineId || `fp_m${idx + 1}`,
                name: card.querySelector('.fp-m-name')?.value || `เครื่องกรองที่ ${idx + 1}`,
                active: !!card.querySelector('.fp-m-active')?.checked,
                sheetsPerChange: Math.max(1, Math.round(Number(card.querySelector('.fp-m-sheets')?.value) || 40)),
                recipe
            };
        });
    }

    function renderFilterPaperSettingsPane(metrics) {
        const listEl = document.getElementById('fpMachinesConfigList');
        if (!listEl) return;
        const machines = fpSettingsDraftMachines || metrics.data.machines;
        const pctEl = document.getElementById('fpAlertPct');
        if (pctEl) pctEl.value = metrics.data.alerts.preventiveThresholdPct || 85;
        const fbEl = document.getElementById('fpAlertFallbackVol');
        if (fbEl) fbEl.value = metrics.data.alerts.fallbackRatedVolumePerChange || 0;

        listEl.innerHTML = machines.map((m, idx) => {
            const recipeRows = (m.recipe || []).map((r, rIdx) => `
                <div class="fp-machine-recipe-row flex items-center gap-1.5">
                    <select class="fp-rec-item flex-1 min-w-0 px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-[11px] font-bold">
                        ${buildFpSkuOptionsHtml(metrics.items, r.itemId)}
                    </select>
                    <input type="number" min="1" step="1" value="${r.qty}" class="fp-rec-qty w-16 px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-[11px] font-extrabold text-right">
                    <button type="button" onclick="window.StockMSUI.removeFilterPaperRecipeRow(${idx}, ${rIdx})" class="w-6 h-6 rounded-lg bg-rose-50 text-rose-600 text-[10px]"><i class="fas fa-times"></i></button>
                </div>
            `).join('');
            return `
                <div class="fp-machine-card p-3.5 rounded-2xl bg-white border border-slate-200 space-y-2.5" data-machine-id="${escapeHtml(m.id)}">
                    <div class="flex items-center justify-between gap-2">
                        <input type="text" value="${escapeHtml(m.name)}" class="fp-m-name font-extrabold text-xs sm:text-sm text-slate-800 px-2.5 py-1 rounded-lg border border-slate-200 bg-slate-50 flex-1 min-w-0" placeholder="ชื่อเครื่องกรอง">
                        <label class="flex items-center gap-1.5 text-[11px] font-bold text-emerald-700 whitespace-nowrap cursor-pointer">
                            <input type="checkbox" class="fp-m-active rounded text-emerald-600" ${m.active !== false ? 'checked' : ''}> เปิดใช้งาน
                        </label>
                        ${machines.length > 1 ? `<button type="button" onclick="window.StockMSUI.removeFilterPaperMachine(${idx})" class="w-7 h-7 rounded-lg bg-rose-50 text-rose-600 text-xs" title="ลบเครื่องกรอง"><i class="fas fa-trash"></i></button>` : ''}
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <div>
                            <label class="block text-[10px] font-bold text-slate-500 uppercase mb-1">จำนวนกระดาษที่ใช้ต่อรอบ (แผ่น)</label>
                            <input type="number" min="1" step="1" value="${m.sheetsPerChange || 40}" class="fp-m-sheets w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-extrabold">
                        </div>
                        <div class="flex items-end">
                            <button type="button" onclick="window.StockMSUI.addFilterPaperRecipeRow(${idx})" class="w-full py-1.5 px-2.5 rounded-lg bg-cyan-50 hover:bg-cyan-100 text-cyan-700 border border-cyan-200 text-[11px] font-extrabold"><i class="fas fa-plus mr-1"></i> ผูกสูตรยี่ห้อ/รุ่นประจำเครื่อง</button>
                        </div>
                    </div>
                    <div class="space-y-1.5">
                        <div class="text-[10px] font-bold text-slate-400">สูตรกระดาษกรองที่ใช้ในเครื่องนี้ (เพิ่มได้ 2+ ยี่ห้อ/รุ่นผสมกัน):</div>
                        ${recipeRows || '<div class="text-[10px] text-slate-400 italic">ยังไม่ได้ผูกสูตร — ระบบจะเลือกจากสต็อกให้อัตโนมัติตอนกดเปลี่ยน</div>'}
                    </div>
                </div>
            `;
        }).join('');
    }

    function addFilterPaperMachine() {
        syncDraftMachinesFromDom();
        const nextIdx = (fpSettingsDraftMachines?.length || 1) + 1;
        fpSettingsDraftMachines.push({
            id: `fp_m${Date.now().toString(36).slice(-4)}`,
            name: `เครื่องกรองที่ ${nextIdx}`,
            active: true,
            sheetsPerChange: 40,
            recipe: []
        });
        renderFilterPaperSettingsPane(StockMSFilterPaperEngine.computeMetrics());
    }

    function removeFilterPaperMachine(idx) {
        syncDraftMachinesFromDom();
        if (!fpSettingsDraftMachines || fpSettingsDraftMachines.length <= 1) return;
        fpSettingsDraftMachines.splice(idx, 1);
        renderFilterPaperSettingsPane(StockMSFilterPaperEngine.computeMetrics());
    }

    function addFilterPaperRecipeRow(mIdx) {
        syncDraftMachinesFromDom();
        const m = StockMSFilterPaperEngine.computeMetrics();
        if (!m.items.length) {
            if (typeof Swal !== 'undefined') Swal.fire('ยังไม่มีรายการกระดาษกรอง', 'กรุณาเพิ่มยี่ห้อ/รุ่นในแท็บ "สต็อกกระดาษกรอง" ก่อนผูกสูตร', 'info');
            return;
        }
        const target = fpSettingsDraftMachines[mIdx];
        if (!target) return;
        target.recipe = target.recipe || [];
        target.recipe.push({ itemId: m.items[0].id, qty: Math.max(1, Math.round((target.sheetsPerChange || 40) / 2)) });
        renderFilterPaperSettingsPane(m);
    }

    function removeFilterPaperRecipeRow(mIdx, rIdx) {
        syncDraftMachinesFromDom();
        const target = fpSettingsDraftMachines[mIdx];
        if (!target || !Array.isArray(target.recipe)) return;
        target.recipe.splice(rIdx, 1);
        renderFilterPaperSettingsPane(StockMSFilterPaperEngine.computeMetrics());
    }

    async function submitFilterPaperSettings() {
        syncDraftMachinesFromDom();
        const pct = Number(document.getElementById('fpAlertPct')?.value) || 85;
        const fbVol = Number(document.getElementById('fpAlertFallbackVol')?.value) || 0;
        try {
            await StockMSFilterPaperEngine.saveSettings(fpSettingsDraftMachines, {
                preventiveThresholdPct: pct,
                fallbackRatedVolumePerChange: fbVol
            });
            const fresh = StockMSFilterPaperEngine.computeMetrics();
            fpSettingsDraftMachines = JSON.parse(JSON.stringify(fresh.data.machines));
            renderFilterPaperModal();
            if (typeof Swal !== 'undefined') Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: 'บันทึกตั้งค่าเครื่องกรองแล้ว', showConfirmButton: false, timer: 1800 });
        } catch (err) {
            if (typeof Swal !== 'undefined') Swal.fire('ผิดพลาด', err.message, 'error');
        }
    }

    function renderFilterPaperModal() {
        if (!document.getElementById('filterPaperModal')) return;
        const m = StockMSFilterPaperEngine.computeMetrics();

        // Alert banner
        const alertBanner = document.getElementById('fpAlertBanner');
        if (alertBanner) {
            const alertsHtml = [];
            m.lowStockItems.forEach(it => {
                alertsHtml.push(`<div class="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-bold flex flex-wrap items-center justify-between gap-2"><span><i class="fas fa-exclamation-triangle mr-1.5 text-rose-600"></i> สต็อกกระดาษกรองใกล้หมด: <b>${escapeHtml(it.brand)} ${escapeHtml(it.model)}</b> คงเหลือ ${it.stockQty.toLocaleString()} แผ่น (เกณฑ์ ≤ ${it.minStock.toLocaleString()} แผ่น)</span><button type="button" onclick="window.StockMSUI.promptAdjustFilterPaperStock('${escapeHtml(it.id)}')" class="px-2.5 py-1 rounded-lg bg-rose-600 text-white text-[10px] font-extrabold">+ รับเข้าสต็อก</button></div>`);
            });
            m.preventiveDueMachines.forEach(mc => {
                const isDue = mc.preventiveStatus === 'due';
                alertsHtml.push(`<div class="p-2.5 rounded-xl ${isDue ? 'bg-rose-50 border-rose-200 text-rose-800' : 'bg-amber-50 border-amber-200 text-amber-900'} border text-xs font-bold flex flex-wrap items-center justify-between gap-2"><span><i class="fas fa-bell mr-1.5"></i> ${escapeHtml(mc.name)}: ${isDue ? 'ครบกำหนดเปลี่ยนกระดาษกรอง Preventive!' : 'ใกล้ถึงรอบเปลี่ยนกระดาษกรอง'} (กรองสะสม ${mc.volumeSinceLastChange.toLocaleString()} / ${mc.targetCycleVolume.toLocaleString()} L • ${mc.usagePct}%)</span><button type="button" onclick="window.StockMSUI.switchFilterPaperTab('replace')" class="px-2.5 py-1 rounded-lg bg-cyan-600 text-white text-[10px] font-extrabold">เปลี่ยนรอบนี้เลย</button></div>`);
            });
            alertBanner.innerHTML = alertsHtml.join('');
            alertBanner.classList.toggle('hidden', alertsHtml.length === 0);
        }

        // KPI strip
        const kpiEl = document.getElementById('fpKpiStrip');
        if (kpiEl) {
            kpiEl.innerHTML = `
                <div class="p-3 rounded-2xl bg-cyan-50 border border-cyan-200">
                    <div class="text-[10px] font-bold text-cyan-700 uppercase">อัตราการใช้กระดาษกรอง/แผ่น</div>
                    <div class="text-lg sm:text-xl font-black text-cyan-900 tabular-nums mt-0.5">${m.latestRateLitersPerSheet > 0 ? m.latestRateLitersPerSheet.toLocaleString() : '-'} <span class="text-xs font-bold">ลิตร/แผ่น</span></div>
                    <div class="text-[10px] text-cyan-700 mt-0.5">เฉลี่ยสะสม: <b>${m.avgRateLitersPerSheet > 0 ? m.avgRateLitersPerSheet.toLocaleString() + ' L/แผ่น' : 'รอรอบแรก'}</b></div>
                </div>
                <div class="p-3 rounded-2xl bg-emerald-50 border border-emerald-200">
                    <div class="text-[10px] font-bold text-emerald-700 uppercase">สต็อกกระดาษกรองคงโรง</div>
                    <div class="text-lg sm:text-xl font-black text-emerald-900 tabular-nums mt-0.5">${m.totalStockQty.toLocaleString()} <span class="text-xs font-bold">แผ่น</span></div>
                    <div class="text-[10px] text-emerald-700 mt-0.5">มูลค่า ${m.totalStockValue.toLocaleString(undefined, { maximumFractionDigits: 0 })} บาท (${m.items.length} รุ่น)</div>
                </div>
                <div class="p-3 rounded-2xl bg-indigo-50 border border-indigo-200">
                    <div class="text-[10px] font-bold text-indigo-700 uppercase">ต้นทุนกระดาษกรองต่อลิตร</div>
                    <div class="text-lg sm:text-xl font-black text-indigo-900 tabular-nums mt-0.5">${m.costPerLiter > 0 ? m.costPerLiter.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 }) : '-'} <span class="text-xs font-bold">บาท/L</span></div>
                    <div class="text-[10px] text-indigo-700 mt-0.5">ใช้ไปแล้ว ${m.totalSheetsUsed.toLocaleString()} แผ่น • ${m.totalCost.toLocaleString(undefined, { maximumFractionDigits: 0 })} บ.</div>
                </div>
                <div class="p-3 rounded-2xl ${m.alertCount > 0 ? 'bg-rose-50 border-rose-200' : 'bg-slate-50 border-slate-200'} border">
                    <div class="text-[10px] font-bold ${m.alertCount > 0 ? 'text-rose-700' : 'text-slate-600'} uppercase">แจ้งเตือนสต็อก &amp; Preventive</div>
                    <div class="text-lg sm:text-xl font-black ${m.alertCount > 0 ? 'text-rose-800' : 'text-slate-800'} tabular-nums mt-0.5">${m.alertCount} <span class="text-xs font-bold">รายการ</span></div>
                    <div class="text-[10px] ${m.alertCount > 0 ? 'text-rose-700' : 'text-slate-500'} mt-0.5">ใกล้หมด ${m.lowStockCount} รุ่น • ถึงรอบเปลี่ยน ${m.preventiveDueCount} เครื่อง</div>
                </div>
            `;
        }

        // Replace pane
        const mSel = document.getElementById('fpReplaceMachineSelect');
        if (mSel) {
            const prevVal = mSel.value;
            const activeMs = m.machines.filter(x => x.active !== false);
            const listForSelect = activeMs.length ? activeMs : m.machines;
            mSel.innerHTML = listForSelect.map(mc => `<option value="${escapeHtml(mc.id)}">${escapeHtml(mc.name)} (${mc.sheetsPerChange} แผ่น/รอบ)${mc.preventiveStatus === 'due' ? ' 🔴 ครบกำหนด' : (mc.preventiveStatus === 'warn' ? ' 🟠 ใกล้ถึงรอบ' : '')}</option>`).join('');
            if (prevVal && listForSelect.some(x => x.id === prevVal)) mSel.value = prevVal;
            const volInp = document.getElementById('fpReplaceVolume');
            if (volInp && !volInp.__fpBound) {
                volInp.__fpBound = true;
                volInp.addEventListener('input', () => { volInp.dataset.userEdited = '1'; });
            }
            onFilterPaperMachineChange();
        }

        const hCount = document.getElementById('fpHistoryCountBadge');
        if (hCount) hCount.textContent = `${m.history.length} รอบ`;
        const hBody = document.getElementById('fpHistoryTableBody');
        if (hBody) {
            if (!m.history.length) {
                hBody.innerHTML = '<tr><td colspan="7" class="px-3 py-8 text-center text-slate-400">ยังไม่มีประวัติการเปลี่ยนกระดาษกรอง</td></tr>';
            } else {
                hBody.innerHTML = m.history.map((h, idx) => {
                    const dt = (h.changedAt || '').replace('T', ' ').slice(0, 16);
                    const skuLines = (h.itemsUsed || []).map(u => `${escapeHtml(u.brand)} ${escapeHtml(u.model)} ×<b>${u.qty}</b>`).join('<br>');
                    return `
                        <tr class="hover:bg-slate-50">
                            <td class="px-2.5 py-2 whitespace-nowrap"><div class="font-extrabold text-slate-700">#${m.history.length - idx}</div><div class="text-[10px] font-mono text-slate-400">${escapeHtml(dt)}</div></td>
                            <td class="px-2.5 py-2 font-bold text-slate-700 whitespace-nowrap">${escapeHtml(h.machineName)}</td>
                            <td class="px-2.5 py-2 text-[11px] text-slate-700">${skuLines} <div class="text-[10px] text-slate-400">รวม ${h.totalSheets.toLocaleString()} แผ่น</div></td>
                            <td class="px-2.5 py-2 text-right font-bold tabular-nums">${h.filteredVolume.toLocaleString()}</td>
                            <td class="px-2.5 py-2 text-right font-black text-cyan-700 tabular-nums">${h.rateLitersPerSheet.toLocaleString()}</td>
                            <td class="px-2.5 py-2 text-right tabular-nums"><div class="font-bold">${h.totalCost.toLocaleString(undefined, { maximumFractionDigits: 0 })}</div><div class="text-[10px] text-slate-400">${h.costPerLiter.toLocaleString(undefined, { maximumFractionDigits: 3 })} บ./L</div></td>
                            <td class="px-2.5 py-2 text-center"><button type="button" onclick="window.StockMSUI.deleteFilterPaperCycle('${escapeHtml(h.id)}')" class="text-rose-500 hover:text-rose-700 p-1" title="ลบ"><i class="fas fa-trash-alt"></i></button></td>
                        </tr>
                    `;
                }).join('');
            }
        }

        // Stock pane
        const sBody = document.getElementById('fpStockTableBody');
        if (sBody) {
            if (!m.items.length) {
                sBody.innerHTML = '<tr><td colspan="7" class="px-3 py-8 text-center text-slate-400">ยังไม่มีสต็อกกระดาษกรอง กรุณาเพิ่มยี่ห้อและรุ่นด้านบน</td></tr>';
            } else {
                sBody.innerHTML = m.items.map(it => `
                    <tr class="hover:bg-slate-50 ${it.isLowStock ? 'bg-rose-50/40' : ''}">
                        <td class="px-3 py-2.5"><div class="font-extrabold text-slate-800">${escapeHtml(it.brand)}</div><div class="text-[11px] text-slate-500">รุ่น ${escapeHtml(it.model)}</div></td>
                        <td class="px-3 py-2.5 text-right font-bold tabular-nums">${it.unitPrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                        <td class="px-3 py-2.5 text-right font-black tabular-nums ${it.isLowStock ? 'text-rose-700' : 'text-slate-800'}">${it.stockQty.toLocaleString()}</td>
                        <td class="px-3 py-2.5 text-right text-slate-500 tabular-nums">${it.minStock.toLocaleString()}</td>
                        <td class="px-3 py-2.5 text-right font-bold tabular-nums">${it.stockValue.toLocaleString(undefined, { maximumFractionDigits: 0 })}</td>
                        <td class="px-3 py-2.5 text-center">${it.isLowStock ? '<span class="px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 text-[10px] font-extrabold">⚠️ ใกล้หมด</span>' : '<span class="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 text-[10px] font-extrabold">✅ ปกติ</span>'}</td>
                        <td class="px-3 py-2.5 text-center whitespace-nowrap space-x-1">
                            <button type="button" onclick="window.StockMSUI.promptAdjustFilterPaperStock('${escapeHtml(it.id)}')" class="px-2 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold">+ รับเข้า</button>
                            <button type="button" onclick="window.StockMSUI.editFilterPaperItem('${escapeHtml(it.id)}')" class="px-2 py-1 rounded-lg bg-blue-50 text-blue-700 border border-blue-200 text-[10px] font-bold">แก้ไข</button>
                            <button type="button" onclick="window.StockMSUI.deleteFilterPaperItem('${escapeHtml(it.id)}')" class="px-2 py-1 rounded-lg bg-rose-50 text-rose-600 border border-rose-200 text-[10px] font-bold">ลบ</button>
                        </td>
                    </tr>
                `).join('');
            }
        }

        if (fpActiveTab === 'settings') renderFilterPaperSettingsPane(m);
    }

    async function openAdminCompareModal(forceRefresh = false) {
        const s = getSession();
        if (!canViewAllFactories(s)) return;
        const isPrimaryAdmin = isPrimaryAdminSession(s);
        document.getElementById('adminCompareModal')?.classList.remove('hidden');

        // Strictly hide Quota button, Quota banner & Executive Insights except for ID: admin
        const quotaBtn = document.getElementById('adminCompareQuotaBtn');
        if (quotaBtn) {
            quotaBtn.classList.toggle('hidden', !isPrimaryAdmin);
            quotaBtn.classList.toggle('flex', isPrimaryAdmin);
        }
        const quotaBannerEl = document.getElementById('adminCompareQuotaBanner');
        if (quotaBannerEl) {
            quotaBannerEl.classList.toggle('hidden', !isPrimaryAdmin);
            if (!isPrimaryAdmin) quotaBannerEl.innerHTML = '';
        }
        const insightsWrap = document.getElementById('adminInsightsSectionWrap');
        if (insightsWrap) {
            insightsWrap.classList.toggle('hidden', !isPrimaryAdmin);
            if (!isPrimaryAdmin) {
                const gridEl = document.getElementById('adminFactoryInsightsGrid');
                if (gridEl) gridEl.innerHTML = '';
            }
        }
        const titleEl = document.getElementById('adminCompareModalTitle');
        if (titleEl) {
            titleEl.textContent = isPrimaryAdmin
                ? 'เปรียบเทียบข้อมูลทุกโรงงาน & บทสรุปคำแนะนำผู้บริหาร'
                : `เปรียบเทียบข้อมูลทุกโรงงาน (${GROUP_NAME})`;
        }

        const rows = await loadAllFactoriesComparison(Boolean(forceRefresh));
        if (isPrimaryAdmin) {
            renderAdminCompareQuotaBanner(rows);
        }
        const activeRows = rows.filter(hasFactoryData);
        const hiddenEmptyCount = Math.max(0, rows.length - activeRows.length);
        adminCompareCachedRows = activeRows;

        const totalNetworkStock = activeRows.reduce((sum, r) => sum + r.analytics.totalVol, 0);
        const totalNetworkCap = activeRows.reduce((sum, r) => sum + r.analytics.totalCap, 0);
        const totalNetworkProd30 = activeRows.reduce((sum, r) => sum + (Number(r.analytics.prod30d) || 0), 0);
        const totalNetworkPack30 = activeRows.reduce((sum, r) => sum + (Number(r.analytics.pack30d) || 0), 0);
        const netUtil = totalNetworkCap > 0 ? ((totalNetworkStock / totalNetworkCap) * 100).toFixed(1) : '0.0';
        const criticalCount = activeRows.filter(r => r.insight ? r.insight.riskLevel === 'critical' : ((Number(r.analytics.utilizationPct) || 0) < 95 || (Number(r.analytics.qcIssues) || 0) > 0)).length;

        document.getElementById('adminCompareOverview').innerHTML = `
            <div class="p-3 sm:p-3.5 rounded-2xl bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800">
                <div class="text-[10px] sm:text-[11px] font-bold text-blue-600 dark:text-blue-400">โรงงานที่มีข้อมูล</div>
                <div class="text-lg sm:text-xl font-black mt-0.5">${activeRows.length} โรงงาน</div>
                ${hiddenEmptyCount > 0 ? `<div class="text-[10px] text-slate-500 mt-0.5">ซ่อน ${hiddenEmptyCount} โรงงานที่ยังไม่พบข้อมูล</div>` : ''}
            </div>
            <div class="p-3 sm:p-3.5 rounded-2xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800">
                <div class="text-[10px] sm:text-[11px] font-bold text-emerald-600 dark:text-emerald-400">ปริมาณสุรารวมทุกโรงงาน</div>
                <div class="text-lg sm:text-xl font-black mt-0.5 tabular-nums">${totalNetworkStock.toLocaleString()} L</div>
            </div>
            <div class="p-3 sm:p-3.5 rounded-2xl bg-teal-50 border border-teal-200">
                <div class="text-[10px] sm:text-[11px] font-bold text-teal-700">ยอดผลิตรวม 30 วัน</div>
                <div class="text-lg sm:text-xl font-black mt-0.5 tabular-nums text-teal-800">${totalNetworkProd30.toLocaleString()} L</div>
            </div>
            <div class="p-3 sm:p-3.5 rounded-2xl bg-sky-50 border border-sky-200">
                <div class="text-[10px] sm:text-[11px] font-bold text-sky-700">ยอดบรรจุรวม 30 วัน</div>
                <div class="text-lg sm:text-xl font-black mt-0.5 tabular-nums text-sky-800">${totalNetworkPack30.toLocaleString()} L</div>
            </div>
            <div class="p-3 sm:p-3.5 rounded-2xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800">
                <div class="text-[10px] sm:text-[11px] font-bold text-rose-600 dark:text-rose-400">คงคลังรวม ${netUtil}% / เร่งแก้</div>
                <div class="text-lg sm:text-xl font-black mt-0.5">${criticalCount} แห่ง</div>
            </div>
        `;

        document.getElementById('adminCompareTableBody').innerHTML = activeRows.length ? activeRows.map(r => {
            const a = r.analytics;
            const v40Tot = Number(a.v40Total !== undefined ? a.v40Total : (a.v40 + a.vLowOther));
            const free70 = Number(a.freeCap70 !== undefined ? a.freeCap70 : Math.max(0, (a.cap70 || 0) - a.v70));
            const free40 = Number(a.freeCap40 !== undefined ? a.freeCap40 : Math.max(0, (a.cap40 || 0) - v40Tot));
            const utilCls = a.utilizationPct >= 95 ? 'text-emerald-600' : (a.utilizationPct >= 85 ? 'text-amber-600' : 'text-rose-600');
            const badge = a.initialized
                ? `<span class="text-[10px] font-bold text-emerald-600">พร้อมใช้งาน</span>`
                : `<span class="text-[10px] font-bold text-amber-600">ยังไม่ Import</span>`;
            return `
                <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td class="px-3 py-2.5">
                        <div class="font-extrabold text-slate-800 dark:text-white">${escapeHtml(a.factoryName)}</div>
                        <div class="text-[10px] text-slate-400">${escapeHtml(a.username)} • ${badge}</div>
                    </td>
                    <td class="px-3 py-2.5 text-right font-black tabular-nums">${a.totalVol.toLocaleString()}</td>
                    <td class="px-3 py-2.5 text-right text-slate-500 tabular-nums">${a.totalCap.toLocaleString()}</td>
                    <td class="px-3 py-2.5 text-right font-extrabold ${utilCls} tabular-nums">${a.utilizationPct}%</td>
                    <td class="px-3 py-2.5 text-right text-emerald-700 dark:text-emerald-400 font-bold tabular-nums">${a.v70.toLocaleString()}</td>
                    <td class="px-3 py-2.5 text-right text-emerald-600 font-extrabold tabular-nums bg-emerald-50/40">${free70.toLocaleString()}</td>
                    <td class="px-3 py-2.5 text-right text-blue-700 dark:text-blue-400 font-bold tabular-nums">${v40Tot.toLocaleString()}</td>
                    <td class="px-3 py-2.5 text-right text-blue-600 font-extrabold tabular-nums bg-blue-50/40">${free40.toLocaleString()}</td>
                    <td class="px-3 py-2.5 text-center font-bold ${a.qcIssues > 0 ? 'text-rose-600' : 'text-emerald-600'}">${a.qcPassRate}%</td>
                    <td class="px-3 py-2.5 text-right tabular-nums">
                        <div class="font-extrabold text-cyan-700">${(Number(a.filterPaperRateAvg) || Number(a.filterPaperRateLatest) || 0) > 0 ? `${(Number(a.filterPaperRateAvg) || Number(a.filterPaperRateLatest)).toLocaleString()} L/แผ่น` : '-'}</div>
                        ${(a.filterPaperLowStockCount > 0 || a.filterPaperPreventiveDueCount > 0) ? `<div class="text-[9px] font-bold text-rose-600">เตือน ${(a.filterPaperLowStockCount || 0) + (a.filterPaperPreventiveDueCount || 0)} รายการ</div>` : `<div class="text-[9px] text-slate-400">${(Number(a.filterPaperStockTotal) || 0).toLocaleString()} แผ่น</div>`}
                    </td>
                    <td class="px-3 py-2.5 text-center">
                        <button type="button" onclick="window.StockMSAuth.switchAdminFactory('${escapeHtml(a.username)}'); window.StockMSUI.closeModal('adminCompareModal');" class="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[10px] font-bold">ดูคลัง</button>
                    </td>
                </tr>
            `;
        }).join('') : '<tr><td colspan="11" class="px-4 py-6 text-center text-xs text-slate-400">ยังไม่มีโรงงานที่มีข้อมูลสำหรับเปรียบเทียบ</td></tr>';

        // Render Comparison Bar Chart with Working Volume Top-Cap Limit Lines (70° & 40°, no overlapping labels)
        const canvas = document.getElementById('adminCompareBarCanvas');
        if (canvas && typeof Chart !== 'undefined') {
            if (adminCompareChart) { adminCompareChart.destroy(); adminCompareChart = null; }
            if (activeRows.length > 0) {
                const cap70Arr = activeRows.map(r => r.analytics.cap70 || 0);
                const cap40Arr = activeRows.map(r => r.analytics.cap40 || 0);

                const workingVolLimitPlugin = {
                    id: 'stockmsWorkingVolCaps',
                    afterDatasetsDraw(chart) {
                        const { ctx, scales } = chart;
                        const yScale = scales.y;
                        if (!yScale) return;
                        const meta70 = chart.getDatasetMeta(0);
                        const meta40 = chart.getDatasetMeta(1);
                        ctx.save();
                        activeRows.forEach((r, idx) => {
                            const drawCap = (barEl, capVal, strokeColor) => {
                                if (!barEl || !capVal) return;
                                const yPos = yScale.getPixelForValue(capVal);
                                const halfW = Math.max(7, (barEl.width || 16) * 0.46);
                                ctx.strokeStyle = strokeColor;
                                ctx.lineWidth = 2;
                                ctx.setLineDash([4, 2]);
                                ctx.beginPath();
                                ctx.moveTo(barEl.x - halfW, yPos);
                                ctx.lineTo(barEl.x + halfW, yPos);
                                ctx.stroke();

                                ctx.setLineDash([]);
                                ctx.beginPath();
                                ctx.moveTo(barEl.x - halfW, yPos - 3);
                                ctx.lineTo(barEl.x - halfW, yPos + 3);
                                ctx.moveTo(barEl.x + halfW, yPos - 3);
                                ctx.lineTo(barEl.x + halfW, yPos + 3);
                                ctx.stroke();
                            };
                            if (meta70 && !meta70.hidden && meta70.data?.[idx]) drawCap(meta70.data[idx], r.analytics.cap70, '#047857');
                            if (meta40 && !meta40.hidden && meta40.data?.[idx]) drawCap(meta40.data[idx], r.analytics.cap40, '#1d4ed8');
                        });
                        ctx.restore();
                    }
                };

                adminCompareChart = new Chart(canvas.getContext('2d'), {
                    type: 'bar',
                    data: {
                        labels: activeRows.map(r => r.analytics.username.toUpperCase()),
                        datasets: [
                            { label: 'คงคลัง 70° (L)', data: activeRows.map(r => r.analytics.v70), backgroundColor: '#10b981', borderRadius: 6, barPercentage: 0.72, categoryPercentage: 0.76, order: 2, datalabels: { display: false } },
                            { label: 'คงคลัง 40°/ต่ำกว่า (L)', data: activeRows.map(r => Number(r.analytics.v40Total !== undefined ? r.analytics.v40Total : (r.analytics.v40 + r.analytics.vLowOther))), backgroundColor: '#3b82f6', borderRadius: 6, barPercentage: 0.72, categoryPercentage: 0.76, order: 2, datalabels: { display: false } },
                            { label: 'ลิมิต WV (70°)', data: cap70Arr, type: 'line', showLine: false, borderColor: '#047857', backgroundColor: '#047857', borderDash: [4, 2], borderWidth: 2, pointStyle: 'line', pointRadius: 0, pointHoverRadius: 0, fill: false, order: 1, datalabels: { display: false } },
                            { label: 'ลิมิต WV (40°)', data: cap40Arr, type: 'line', showLine: false, borderColor: '#1d4ed8', backgroundColor: '#1d4ed8', borderDash: [4, 2], borderWidth: 2, pointStyle: 'line', pointRadius: 0, pointHoverRadius: 0, fill: false, order: 1, datalabels: { display: false } }
                        ]
                    },
                    plugins: [
                        workingVolLimitPlugin,
                        createSmartDataLabelsPlugin({
                            id: 'stockmsWorkingVolBarLabels',
                            mode: 'vertical-bar',
                            skipDatasets: [2, 3],
                            getAvoidYPixels: (ch) => {
                                const ys = ch.scales.y;
                                if (!ys) return [];
                                return activeRows.map(r => [
                                    r.analytics.cap70 ? ys.getPixelForValue(r.analytics.cap70) : undefined,
                                    r.analytics.cap40 ? ys.getPixelForValue(r.analytics.cap40) : undefined
                                ]);
                            }
                        })
                    ],
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        layout: { padding: { top: 18, right: 8, left: 4, bottom: 2 } },
                        interaction: { mode: 'index', intersect: false },
                        plugins: {
                            datalabels: { display: false },
                            legend: {
                                position: 'bottom',
                                labels: { usePointStyle: true, boxWidth: 14, padding: 10, font: { size: 10, family: 'Sarabun', weight: 'bold' } }
                            },
                            tooltip: {
                                callbacks: {
                                    label: (ctx) => `${ctx.dataset.label}: ${Number(ctx.parsed.y || 0).toLocaleString()} L`
                                }
                            }
                        },
                        scales: {
                            x: {
                                grid: { display: false },
                                ticks: { font: { size: 10, family: 'Sarabun', weight: 'bold' } }
                            },
                            y: {
                                beginAtZero: true,
                                suggestedMax: Math.max(...cap70Arr, ...cap40Arr, 1000) * 1.12,
                                grid: { color: 'rgba(148, 163, 184, 0.18)' },
                                ticks: { font: { size: 10, family: 'Sarabun' }, callback: formatCompactLitersAxis }
                            }
                        }
                    }
                });
            }
        }

        renderAdminTopRankSection(activeRows);
        renderAdminExtraVisuals(activeRows);
        if (isPrimaryAdmin) {
            renderAdminFactoryInsightsGrid(activeRows);
        }
    }

    function formatBytesCompact(bytes) {
        const b = Number(bytes) || 0;
        if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
        if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MiB`;
        if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
        return `${b} B`;
    }

    function renderQuotaBarRow(label, usedText, limitText, pct, subText) {
        const safePct = Math.max(0, Number(pct) || 0);
        const barW = Math.min(100, safePct);
        const barCls = safePct >= 85 ? 'bg-rose-500' : (safePct >= 60 ? 'bg-amber-500' : 'bg-emerald-500');
        const txtCls = safePct >= 85 ? 'text-rose-700' : (safePct >= 60 ? 'text-amber-700' : 'text-emerald-700');
        return `
            <div class="space-y-1">
                <div class="flex items-center justify-between gap-2 text-[11px]">
                    <span class="font-bold text-slate-700">${escapeHtml(label)}</span>
                    <span class="tabular-nums font-extrabold ${txtCls}">${escapeHtml(usedText)} <span class="text-slate-400 font-semibold">/ ${escapeHtml(limitText)}</span> (${safePct.toFixed(1)}%)</span>
                </div>
                <div class="w-full h-2 rounded-full bg-slate-200/80 overflow-hidden">
                    <div class="h-full rounded-full ${barCls} transition-all" style="width:${barW}%"></div>
                </div>
                ${subText ? `<div class="text-[10px] text-slate-500">${escapeHtml(subText)}</div>` : ''}
            </div>
        `;
    }

    function renderAdminCompareQuotaBanner(rows) {
        const el = document.getElementById('adminCompareQuotaBanner');
        if (!el) return;
        if (!isPrimaryAdminSession()) {
            el.classList.add('hidden');
            el.innerHTML = '';
            return;
        }
        el.classList.remove('hidden');
        const rep = getQuotaReport(rows);
        const stCls = rep.guardActive ? 'bg-rose-50 border-rose-300 text-rose-900' : 'bg-emerald-50/70 border-emerald-200 text-emerald-950';
        el.innerHTML = `
            <div class="p-3 rounded-2xl border ${stCls} flex flex-wrap items-center justify-between gap-2 text-xs">
                <div class="flex flex-wrap items-center gap-3">
                    <span class="font-extrabold flex items-center gap-1.5"><i class="fas fa-database text-emerald-600"></i> โควต้าฐานข้อมูลกลาง (${escapeHtml(GROUP_SHORT_NAME)}):</span>
                    <span class="tabular-nums">Reads วันนี้ <b>${rep.daily.reads.toLocaleString()}</b>/50k (${rep.pcts.dailyReads}%)</span>
                    <span class="tabular-nums">Writes วันนี้ <b>${rep.daily.writes.toLocaleString()}</b>/20k (${rep.pcts.dailyWrites}%)</span>
                    <span class="tabular-nums">Egress เดือนนี้ <b>${formatBytesCompact(rep.monthly.egressBytes)}</b>/10 GiB (${rep.pcts.monthlyEgress}%)</span>
                    <span class="tabular-nums">Storage รวม <b>${formatBytesCompact(rep.totalStorageBytes)}</b>/1 GiB (${rep.pcts.storage}%)</span>
                </div>
                <button type="button" onclick="window.StockMSUI.openAdminQuotaModal(false)" class="px-2.5 py-1 rounded-xl bg-white hover:bg-emerald-100 text-emerald-800 border border-emerald-300 text-[11px] font-extrabold whitespace-nowrap">ดูรายละเอียด &amp; Archive (3 ปี)</button>
            </div>
        `;
    }

    async function archiveFactoryOldMonths(factoryId, keepMonths = DEFAULT_ARCHIVE_KEEP_MONTHS) {
        const s = getSession();
        if (!isPrimaryAdminSession(s)) return;
        if (!factoryId) return;
        const safeKeepMonths = Math.max(12, Number(keepMonths) || DEFAULT_ARCHIVE_KEEP_MONTHS);
        const now = new Date();
        const cutoff = new Date(now.getFullYear(), now.getMonth() - safeKeepMonths, 1);
        const cutoffYear = cutoff.getFullYear();
        const cutoffMonth = String(cutoff.getMonth() + 1).padStart(2, '0');
        const cutoffCe = `${cutoffYear}-${cutoffMonth}-01`;
        const cutoffBe = `${cutoffYear + 543}-${cutoffMonth}-01`;
        const yearsLabel = safeKeepMonths % 12 === 0 ? `${safeKeepMonths / 12} ปี (${safeKeepMonths} เดือน)` : `${safeKeepMonths} เดือน`;
        const confirm = typeof Swal !== 'undefined' ? await Swal.fire({
            title: `Archive ข้อมูลเก่าเกิน ${yearsLabel} (${factoryId})?`,
            icon: 'warning',
            html: `
                <div class="text-left text-xs space-y-2 bg-slate-50 p-3 rounded-xl border border-slate-200">
                    <div>1. ระบบจะดาวน์โหลดไฟล์ <b>Backup JSON ฉบับเต็ม (ออฟไลน์)</b> เก็บไว้ในเครื่องก่อนอัตโนมัติ</div>
                    <div>2. คำนวณยอดคงเหลือทุกถังก่อนวันที่ <b>${escapeHtml(cutoffBe)}</b> รวมเป็นยอดตั้งต้น (<code>INITIAL_IN</code>)</div>
                    <div>3. ลบรายการ/chunk ที่เก่ากว่า <b>${escapeHtml(cutoffBe)}</b> ออกจากฐานข้อมูลกลางเพื่อคุม Storage &amp; Egress</div>
                </div>
            `,
            showCancelButton: true,
            confirmButtonText: 'สำรองไฟล์ออฟไลน์และ Archive เลย',
            cancelButtonText: 'ยกเลิก',
            confirmButtonColor: '#059669'
        }) : { isConfirmed: true };
        if (!confirm.isConfirmed) return;

        const payload = (factoryId === getActiveFactoryId())
            ? readWorkingPayload(factoryId)
            : await loadFactoryFromCloud(factoryId);
        if (!payload) return;

        const allTxs = Array.isArray(payload.liquor_transactions) ? payload.liquor_transactions : [];
        const oldTxs = [];
        const keptTxs = [];
        allTxs.forEach(tx => {
            const mk = extractCeMonthKeyFromTx(tx);
            if (mk !== 'legacy' && `${mk}-01` < cutoffCe) oldTxs.push(tx);
            else keptTxs.push(tx);
        });
        if (oldTxs.length === 0) {
            if (typeof Swal !== 'undefined') Swal.fire('ไม่มีข้อมูลเก่ากว่าเกณฑ์', `โรงงาน ${factoryId} ไม่มีรายการก่อน ${cutoffBe}`, 'info');
            return;
        }

        exportUnifiedBackup({ factoryId, explicitPayload: payload, sourceApp: 'AdminArchive3Y' });

        // Sort old transactions chronologically (CE date + numeric ID) before accumulating tank balances
        const sortedOldTxs = [...oldTxs].sort((a, b) => {
            const da = normalizeDateBE(a?.date || '');
            const db = normalizeDateBE(b?.date || '');
            if (da !== db) return da.localeCompare(db);
            const na = Number(a?.id), nb = Number(b?.id);
            if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
            return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
        });
        const balByTank = {};
        const degByTank = {};
        sortedOldTxs.forEach(tx => {
            const tid = tx.tankId;
            if (!tid) return;
            const v = parseFloat(tx.volume ?? tx.vol ?? 0) || 0;
            const tp = String(tx.type || '').toUpperCase();
            if (tx.targetDegree) degByTank[tid] = String(tx.targetDegree);
            if (tp === 'IN' || tp === 'INITIAL_IN' || tp === 'TRANSFER_IN' || tp === 'BLEND_IN') {
                balByTank[tid] = (balByTank[tid] || 0) + v;
            } else if (tp === 'OUT' || tp === 'TRANSFER_OUT' || tp === 'BLEND_OUT') {
                balByTank[tid] = Math.max(0, (balByTank[tid] || 0) - v);
            }
        });
        // Assign deterministic low IDs strictly below existing kept IDs so INITIAL_IN always runs before any same-day OUT
        const keptNumericIds = keptTxs.map(t => Number(t?.id)).filter(n => Number.isFinite(n) && n > 0);
        const minKeptId = keptNumericIds.length ? Math.min(...keptNumericIds) : 100000;
        const tankEntries = Object.entries(balByTank).filter(([, vol]) => (Math.round(vol * 1000) / 1000) > 0.001);
        let baseId = Math.max(1, Math.min(1000, minKeptId - tankEntries.length - 10));
        const usedIds = new Set(keptTxs.map(t => String(t?.id)));
        const rollupTxs = [];
        tankEntries.forEach(([tid, vol]) => {
            const rounded = Math.round(vol * 1000) / 1000;
            while (usedIds.has(String(baseId))) baseId++;
            usedIds.add(String(baseId));
            rollupTxs.push({
                id: baseId++,
                date: cutoffCe,
                tankId: tid,
                type: 'INITIAL_IN',
                volume: rounded,
                batch: `ARCHIVE-${cutoffBe.slice(0, 7)}`,
                targetDegree: degByTank[tid] || undefined,
                notes: `ยอดยกมาจาก Archive ออฟไลน์ก่อน ${cutoffBe} (${oldTxs.length} รายการ)`
            });
        });

        const nextPayload = clonePayloadSnapshot(payload);
        nextPayload.liquor_transactions = [...rollupTxs, ...keptTxs];
        if (nextPayload.planning_data?.frontendMeta?.days) {
            Object.keys(nextPayload.planning_data.frontendMeta.days).forEach(dk => {
                const mk = extractCeMonthKeyFromTx({ date: dk });
                if (mk !== 'legacy' && `${mk}-01` < cutoffCe) {
                    delete nextPayload.planning_data.frontendMeta.days[dk];
                }
            });
        }
        const ok = await window.StockMSStorage.commitActivePayload(nextPayload, {
            factoryId,
            action: 'ADMIN_ARCHIVE_ROLLUP',
            category: 'data',
            actionLabel: `Archive ข้อมูลเก่าเกิน ${yearsLabel}`,
            summaryText: `ลดรายการจาก ${allTxs.length} เหลือ ${nextPayload.liquor_transactions.length} รายการ (รวมยอดยกมา ${rollupTxs.length} ถัง ณ ${cutoffBe})`,
            forceAudit: true
        });
        adminCompareCacheRows = null;
        if (typeof Swal !== 'undefined') {
            Swal.fire(ok ? 'Archive สำเร็จ!' : 'Archive ในเครื่องแล้ว (รอซิงค์)', `ตัดรายการเก่า ${oldTxs.length.toLocaleString()} รายการออกและยกยอด ${rollupTxs.length} ถังเรียบร้อย`, ok ? 'success' : 'warning');
        }
        await openAdminQuotaModal(true);
    }

    async function openAdminQuotaModal(forceRefresh = false) {
        const s = getSession();
        if (!isPrimaryAdminSession(s)) return;
        const modal = document.getElementById('adminQuotaModal');
        const body = document.getElementById('adminQuotaModalBody');
        if (!modal || !body) return;
        modal.classList.remove('hidden');
        bringModalToFront(modal);
        body.innerHTML = `<div class="py-10 text-center text-xs text-slate-400 font-bold"><i class="fas fa-spinner fa-spin mr-1.5"></i> กำลังประมวลผลโควต้าฐานข้อมูล...</div>`;

        let rows = adminCompareCacheRows;
        if (forceRefresh || !rows) {
            try { rows = await loadAllFactoriesComparison(Boolean(forceRefresh)); } catch (e) { rows = []; }
        }
        const rep = getQuotaReport(rows || []);
        const lim = rep.limits;
        const numFactories = Math.max(1, rep.storageEntries.length || GROUP_EXPECTED_FACTORIES);
        const capFactories = Math.max(numFactories, GROUP_EXPECTED_FACTORIES);
        const perFactoryDailyReads = Math.floor((lim.dailyReads * 0.7) / capFactories);
        const perFactoryDailyWrites = Math.floor((lim.dailyWrites * 0.7) / capFactories);
        const perFactoryDailyEgressMiB = (((lim.monthlyEgressBytes * 0.7) / 30) / (1024 * 1024) / capFactories).toFixed(1);
        const perFactoryStorageMiB = (((lim.storageBytes * 0.75) / (1024 * 1024)) / capFactories).toFixed(1);
        const planDailyReads = Math.round(capFactories * 290);
        const planDailyWrites = Math.round(capFactories * 185);
        const planDailyEgressMiB = (capFactories * 3.8).toFixed(1);
        const totalMonthlyPlanReads = planDailyReads * 30;
        const totalMonthlyPlanWrites = planDailyWrites * 30;
        const cacheTotalReads = rep.daily.reads + rep.daily.cacheSavedReads;
        const cacheHitRate = cacheTotalReads > 0 ? ((rep.daily.cacheSavedReads / cacheTotalReads) * 100).toFixed(1) : '0.0';

        body.innerHTML = `
            <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div class="p-3.5 rounded-2xl border ${rep.guardActive ? 'bg-rose-50 border-rose-300' : 'bg-emerald-50/80 border-emerald-200'}">
                    <div class="text-[10px] font-bold uppercase ${rep.guardActive ? 'text-rose-700' : 'text-emerald-700'}">สถานะโควต้าปัจจุบัน (${escapeHtml(GROUP_NAME)})</div>
                    <div class="text-base font-black mt-0.5 ${rep.guardActive ? 'text-rose-800' : 'text-emerald-900'}">${rep.guardActive ? '⚠️ ใกล้เต็ม (เปิดโหมดประหยัดแล้ว)' : `✅ ปกติ — รองรับ ${capFactories} โรงงาน · เก็บ 3 ปี`}</div>
                    <div class="text-[10.5px] text-slate-600 mt-1">รีเซ็ตโควต้ารายวันในอีก: <b>${escapeHtml(rep.resetCountdown)}</b></div>
                </div>
                <div class="p-3.5 rounded-2xl border border-indigo-200 bg-indigo-50/60">
                    <div class="text-[10px] font-bold uppercase text-indigo-700">ประหยัดจากแคชในเครื่อง (Incremental Chunk Cache)</div>
                    <div class="text-base font-black text-indigo-900 mt-0.5 tabular-nums">ประหยัด ${rep.daily.cacheSavedReads.toLocaleString()} Reads (${cacheHitRate}%)</div>
                    <div class="text-[10.5px] text-slate-600 mt-1">ลด Egress วันนี้: <b>${formatBytesCompact(rep.daily.cacheSavedBytes)}</b> · เดือนนี้: <b>${formatBytesCompact(rep.monthly.cacheSavedBytes)}</b></div>
                </div>
                <div class="p-3.5 rounded-2xl border border-amber-200 bg-amber-50/60">
                    <div class="text-[10px] font-bold uppercase text-amber-800">งบปลอดภัยต่อโรงงาน (เพดาน 70% / ${capFactories} โรงงาน)</div>
                    <div class="text-[11px] font-extrabold text-amber-950 mt-1 space-y-0.5 tabular-nums">
                        <div>Reads: ≤ ${perFactoryDailyReads.toLocaleString()}/วัน · Writes: ≤ ${perFactoryDailyWrites.toLocaleString()}/วัน</div>
                        <div>Egress: ≤ ${perFactoryDailyEgressMiB} MiB/วัน · Storage: ≤ ${perFactoryStorageMiB} MiB/โรงงาน</div>
                    </div>
                </div>
            </div>

            <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div class="p-4 rounded-2xl bg-white border border-slate-200 space-y-3">
                    <div class="flex items-center justify-between border-b border-slate-100 pb-2">
                        <span class="text-xs font-extrabold text-slate-800"><i class="fas fa-calendar-day text-blue-600 mr-1.5"></i> โควต้ารายวัน (Daily • ${escapeHtml(rep.daily.dayKey)} PT)</span>
                        <span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">ฐานข้อมูลแยกกลุ่ม/วัน</span>
                    </div>
                    ${renderQuotaBarRow('Document Reads (อ่านข้อมูล)', rep.daily.reads.toLocaleString(), lim.dailyReads.toLocaleString(), rep.pcts.dailyReads, `แผน ${capFactories} โรงงาน + Auto-Save ~${planDailyReads.toLocaleString()} reads/วัน (${((planDailyReads / lim.dailyReads) * 100).toFixed(1)}%)`)}
                    ${renderQuotaBarRow('Document Writes (เขียน/บันทึก + Auto-Save)', rep.daily.writes.toLocaleString(), lim.dailyWrites.toLocaleString(), rep.pcts.dailyWrites, `แผน ${capFactories} โรงงาน + Auto-Save 12 วิ/45 วิ ~${planDailyWrites.toLocaleString()} writes/วัน (${((planDailyWrites / lim.dailyWrites) * 100).toFixed(1)}%)`)}
                    ${renderQuotaBarRow('Document Deletes (ลบ chunk/log)', rep.daily.deletes.toLocaleString(), lim.dailyDeletes.toLocaleString(), rep.pcts.dailyDeletes, `แผน ${capFactories} โรงงานปกติ ~25 deletes/วัน (0.1%)`)}
                    ${renderQuotaBarRow('Network Egress (รับส่งข้อมูลเฉลี่ย/วัน)', formatBytesCompact(rep.daily.egressBytes), formatBytesCompact(lim.dailyEgressBytes), rep.pcts.dailyEgress, `เกณฑ์เฉลี่ยจาก 10 GiB/เดือน (แผน ${capFactories} โรงงาน ~${planDailyEgressMiB} MiB/วัน)`)}
                </div>

                <div class="p-4 rounded-2xl bg-white border border-slate-200 space-y-3">
                    <div class="flex items-center justify-between border-b border-slate-100 pb-2">
                        <span class="text-xs font-extrabold text-slate-800"><i class="fas fa-calendar-alt text-indigo-600 mr-1.5"></i> โควต้ารายเดือน &amp; พื้นที่รวม (Monthly • ${escapeHtml(rep.monthly.monthKey)})</span>
                        <span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">รอบเก็บข้อมูล 3 ปี</span>
                    </div>
                    ${renderQuotaBarRow('Monthly Reads (สะสม 30 วัน)', rep.monthly.reads.toLocaleString(), lim.monthlyReads.toLocaleString(), rep.pcts.monthlyReads, `คาดการณ์ ${capFactories} โรงงานตามแผน ~${totalMonthlyPlanReads.toLocaleString()} reads/เดือน`)}
                    ${renderQuotaBarRow('Monthly Writes (สะสม 30 วัน)', rep.monthly.writes.toLocaleString(), lim.monthlyWrites.toLocaleString(), rep.pcts.monthlyWrites, `คาดการณ์ ${capFactories} โรงงานตามแผน ~${totalMonthlyPlanWrites.toLocaleString()} writes/เดือน`)}
                    ${renderQuotaBarRow('Network Egress (เพดานจริงรายเดือน)', formatBytesCompact(rep.monthly.egressBytes), '10.00 GiB', rep.pcts.monthlyEgress, `แผนแยกกลุ่ม ${capFactories} โรงงาน ~0.6–1.2 GiB/เดือน (เหลือพื้นที่ >88%)`)}
                    ${renderQuotaBarRow(`Cloud Storage รวม (${numFactories} โรงงาน + ระบบ)`, formatBytesCompact(rep.totalStorageBytes), '1.00 GiB', rep.pcts.storage, `รองรับเก็บออนไลน์ครบ 3 ปี (${DEFAULT_ARCHIVE_KEEP_MONTHS} เดือน) ก่อน Backup ออฟไลน์ & Archive`)}
                </div>
            </div>

            <div class="rounded-2xl border border-slate-200 bg-white overflow-hidden">
                <div class="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                    <span class="text-xs font-extrabold text-slate-800"><i class="fas fa-industry text-teal-600 mr-1.5"></i> การใช้พื้นที่รายโรงงาน &amp; เครื่องมือ Archive รอบ 3 ปี (36 เดือน)</span>
                    <span class="text-[10px] text-slate-500">Reads/Writes/Egress ด้านบนวัดจริงจากเซสชันเครื่องนี้ · Storage ประเมินรวมทุกโรงงานในกลุ่ม</span>
                </div>
                <div class="overflow-x-auto max-h-64">
                    <table class="w-full text-xs text-left">
                        <thead class="bg-slate-100/80 text-[10px] font-bold uppercase text-slate-600 sticky top-0">
                            <tr>
                                <th class="px-3 py-2">โรงงาน</th>
                                <th class="px-3 py-2 text-right">รายการ (Tx)</th>
                                <th class="px-3 py-2 text-center">รูปแบบ Chunk</th>
                                <th class="px-3 py-2 text-right">จำนวน Chunk</th>
                                <th class="px-3 py-2 text-right">พื้นที่โดยประมาณ</th>
                                <th class="px-3 py-2 text-right">% ของ 1 GiB</th>
                                <th class="px-3 py-2 text-center">Backup &amp; Archive (&gt;3 ปี)</th>
                            </tr>
                        </thead>
                        <tbody class="divide-y divide-slate-100">
                            ${rep.storageEntries.length === 0 ? `
                                <tr><td colspan="7" class="px-4 py-5 text-center text-slate-400">กดปุ่ม “อัปเดต” เพื่อดึงสรุปพื้นที่รายโรงงานจากฐานข้อมูล</td></tr>
                            ` : rep.storageEntries.map(f => {
                                const fPct = ((f.estBytes / lim.storageBytes) * 100).toFixed(2);
                                const isMonthly = f.chunkSchema === 'monthly-v1';
                                return `
                                    <tr class="hover:bg-slate-50">
                                        <td class="px-3 py-2 font-bold text-slate-800">${escapeHtml(f.factoryName || f.factoryId)} <span class="text-[10px] font-normal text-slate-400">(${escapeHtml(f.factoryId)})</span></td>
                                        <td class="px-3 py-2 text-right tabular-nums font-bold">${(f.txCount || 0).toLocaleString()}</td>
                                        <td class="px-3 py-2 text-center">
                                            <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold ${isMonthly ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}">${isMonthly ? 'monthly-v1' : 'legacy (แปลงตอนบันทึก)'}</span>
                                        </td>
                                        <td class="px-3 py-2 text-right tabular-nums">${(f.liveChunkCount || 0).toLocaleString()}</td>
                                        <td class="px-3 py-2 text-right tabular-nums font-bold text-indigo-700">${formatBytesCompact(f.estBytes)}</td>
                                        <td class="px-3 py-2 text-right tabular-nums text-slate-600">${fPct}%</td>
                                        <td class="px-3 py-2 text-center">
                                            <button type="button" onclick="window.StockMSUI.archiveFactoryOldMonths('${escapeHtml(f.factoryId)}', ${DEFAULT_ARCHIVE_KEEP_MONTHS})" class="px-2 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-bold whitespace-nowrap" title="สำรองไฟล์ออฟไลน์และตัดข้อมูลเก่าเกิน 3 ปี (36 เดือน)">Archive &gt;3 ปี</button>
                                        </td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                </div>
            </div>
        `;
    }

    async function renderAdminLogsModal(forceCloudSync = false, loadMore = false) {
        const s = getSession();
        if (!s || s.role !== 'admin') return;
        const tbody = document.getElementById('adminLogsTableBody');
        const kpiRow = document.getElementById('adminLogsKpiRow');
        const userSel = document.getElementById('adminLogFilterUser');
        if (!tbody) return;

        // ADR-004: On-Demand paginated fetch (50 docs/page instead of permanent onSnapshot 120!)
        if ((forceCloudSync || loadMore) && fbDb && fbAuth?.currentUser) {
            try {
                let qRef = fbDb.collection('auditLogs').orderBy('timestamp', 'desc').limit(50);
                if (loadMore && adminLogsLastCursorDoc) {
                    qRef = qRef.startAfter(adminLogsLastCursorDoc);
                } else {
                    adminLogsLastCursorDoc = null;
                }
                const snap = await withCloudTimeout(qRef.get(), 10000, 'timeout');
                const map = new Map(readLocalAuditLogs().map(l => [l.id, l]));
                let totalBytes = 0;
                snap.forEach(doc => {
                    const d = doc.data() || {};
                    try { totalBytes += JSON.stringify(d).length; } catch (e) { }
                    map.set(doc.id, { id: doc.id, ...d });
                });
                if (snap.docs.length > 0) adminLogsLastCursorDoc = snap.docs[snap.docs.length - 1];
                adminLogsHasMore = snap.docs.length >= 50;
                trackQuotaOp({ reads: Math.max(1, snap.size), egressBytes: totalBytes });
                saveLocalAuditLogs(Array.from(map.values()));
            } catch (e) { }
        }
        const moreBtn = document.getElementById('btnAdminLogsLoadMore');
        if (moreBtn) moreBtn.classList.toggle('hidden', !adminLogsHasMore || !fbDb);

        const logs = readLocalAuditLogs();
        const prevUserFilter = userSel ? userSel.value : 'ALL';
        const actorsSet = new Set(['admin']);
        Object.keys(getLocalUsersRegistry()).forEach(u => actorsSet.add(u));
        logs.forEach(l => {
            if (l.actor) actorsSet.add(l.actor);
            if (l.target) actorsSet.add(l.target);
        });
        if (userSel) {
            userSel.innerHTML = '<option value="ALL">ทุก User / โรงงาน</option>' + Array.from(actorsSet).sort().map(u => `<option value="${escapeHtml(u)}" ${u === prevUserFilter ? 'selected' : ''}>${escapeHtml(u)}</option>`).join('');
        }

        const fUser = userSel ? userSel.value : 'ALL';
        const fCat = document.getElementById('adminLogFilterCategory')?.value || 'ALL';
        const q = (document.getElementById('adminLogSearchInput')?.value || '').trim().toLowerCase();

        const getDetailsObj = (l) => {
            if (l.details && typeof l.details === 'object') return l.details;
            return {
                category: 'auth',
                actionLabel: l.action || '-',
                summaryText: typeof l.details === 'string' ? l.details : ''
            };
        };

        const filtered = logs.filter(l => {
            const d = getDetailsObj(l);
            if (fUser !== 'ALL' && l.actor !== fUser && l.target !== fUser) return false;
            if (fCat !== 'ALL' && (d.category || 'auth') !== fCat) return false;
            if (q) {
                const hay = `${l.actor || ''} ${l.target || ''} ${l.action || ''} ${d.actionLabel || ''} ${d.summaryText || ''}`.toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });

        const totalRollbackReady = logs.filter(l => getDetailsObj(l).canRollback).length;
        const rollbackCount = logs.filter(l => getDetailsObj(l).category === 'rollback').length;
        const activeFactoriesCount = new Set(logs.filter(l => l.target && l.target !== 'admin').map(l => l.target)).size;

        if (kpiRow) {
            kpiRow.innerHTML = `
                <div class="p-3 rounded-2xl bg-blue-50 border border-blue-200">
                    <div class="text-[10px] font-bold text-blue-600">จำนวน Logs ทั้งหมด</div>
                    <div class="text-xl font-black mt-0.5 tabular-nums">${logs.length}</div>
                </div>
                <div class="p-3 rounded-2xl bg-emerald-50 border border-emerald-200">
                    <div class="text-[10px] font-bold text-emerald-700">จุดย้อนข้อมูล (Snapshots)</div>
                    <div class="text-xl font-black mt-0.5 tabular-nums">${totalRollbackReady} จุด</div>
                </div>
                <div class="p-3 rounded-2xl bg-indigo-50 border border-indigo-200">
                    <div class="text-[10px] font-bold text-indigo-700">โรงงานที่มีความเคลื่อนไหว</div>
                    <div class="text-xl font-black mt-0.5 tabular-nums">${activeFactoriesCount} แห่ง</div>
                </div>
                <div class="p-3 rounded-2xl bg-rose-50 border border-rose-200">
                    <div class="text-[10px] font-bold text-rose-700">Admin ย้อนข้อมูลแล้ว</div>
                    <div class="text-xl font-black mt-0.5 tabular-nums">${rollbackCount} ครั้ง</div>
                </div>
            `;
        }

        if (!filtered.length) {
            tbody.innerHTML = `<tr><td colspan="6" class="px-4 py-8 text-center text-xs text-slate-400">ไม่พบประวัติกิจกรรมตามเงื่อนไขที่เลือก</td></tr>`;
            return;
        }

        tbody.innerHTML = filtered.map(l => {
            const d = getDetailsObj(l);
            const cat = ['tx', 'settings', 'data', 'auth', 'rollback'].includes(d.category) ? d.category : 'auth';
            const dt = l.timestamp ? l.timestamp.replace('T', ' ').slice(0, 19) : '-';
            const hasBefore = d.canRollback && d.txCountBefore !== null && d.txCountBefore !== undefined;
            const hasAfter = d.canRollback && d.txCountAfter !== null && d.txCountAfter !== undefined;
            const snapSummary = d.canRollback
                ? `<div class="text-[10px] font-bold text-slate-700 tabular-nums">${hasBefore ? `${d.txCountBefore} (${Number(d.volBefore || 0).toLocaleString()} L)` : '-'} → ${hasAfter ? `${d.txCountAfter} (${Number(d.volAfter || 0).toLocaleString()} L)` : '-'}</div>
                   <button type="button" onclick="window.StockMSUI.previewLogSnapshot('${escapeHtml(l.id)}')" class="mt-1 text-[10px] font-bold text-blue-600 hover:underline"><i class="fas fa-search-plus mr-0.5"></i> ดูรายละเอียด</button>`
                : `<span class="text-[10px] text-slate-400">บันทึกเหตุการณ์</span>`;

            const hasSingleIds = Array.isArray(d.affectedTxIds) && d.affectedTxIds.length > 0;
            const rollbackControls = (d.canRollback && l.target && l.target !== 'admin')
                ? `<div class="flex flex-col sm:flex-row items-center justify-center gap-1 flex-wrap">
                        ${hasBefore ? `<button type="button" onclick="window.StockMSUI.adminRollbackFactory('${escapeHtml(l.id)}', 'before')" class="px-2 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-[10px] font-extrabold whitespace-nowrap" title="ย้อนกลับไปสถานะก่อนรายการนี้เฉพาะคลัง ${escapeHtml(l.target)}"><i class="fas fa-undo mr-1"></i>ก่อนทำ</button>` : ''}
                        ${hasAfter ? `<button type="button" onclick="window.StockMSUI.adminRollbackFactory('${escapeHtml(l.id)}', 'after')" class="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[10px] font-extrabold whitespace-nowrap" title="ย้อนข้อมูลมาที่จุดเวลานี้เฉพาะคลัง ${escapeHtml(l.target)}"><i class="fas fa-history mr-1"></i>จุดนี้</button>` : ''}
                        ${hasSingleIds ? `<button type="button" onclick="window.StockMSUI.adminRollbackFactory('${escapeHtml(l.id)}', 'single_tx')" class="px-2 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 text-[10px] font-extrabold whitespace-nowrap" title="ย้อนกลับเฉพาะรายการ ID ใน Log นี้ โดยคงรายการอื่นไว้"><i class="fas fa-crosshairs mr-1"></i>เฉพาะ ID</button>` : ''}
                   </div>`
                : `<span class="text-[10px] text-slate-300">-</span>`;

            return `
                <tr class="hover:bg-slate-50/80 transition">
                    <td class="px-3 py-2.5 text-[11px] font-mono text-slate-500 whitespace-nowrap">${escapeHtml(dt)}</td>
                    <td class="px-3 py-2.5 whitespace-nowrap">
                        <div class="font-extrabold text-slate-800">${escapeHtml(l.actor || '-')}</div>
                        <div class="text-[10px] text-slate-500">คลัง: <b>${escapeHtml(l.target || '-')}</b></div>
                    </td>
                    <td class="px-3 py-2.5 whitespace-nowrap">
                        <div class="inline-flex flex-wrap items-center gap-1">
                            <span class="stockms-log-badge ${cat}">${escapeHtml(d.actionLabel || l.action)}</span>
                            ${d.sourceApp === 'Frontend' ? `<span class="px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 border border-emerald-300 text-[9px] font-extrabold">Frontend</span>` : ''}
                        </div>
                    </td>
                    <td class="px-3 py-2.5 text-[11px] text-slate-700">${escapeHtml(d.summaryText || '-')}</td>
                    <td class="px-3 py-2.5 text-center">${snapSummary}</td>
                    <td class="px-3 py-2.5 text-center">${rollbackControls}</td>
                </tr>
            `;
        }).join('');
    }

    async function openAdminLogsModal() {
        const s = getSession();
        if (!s || s.role !== 'admin') return;
        unreadAdminLogsCount = 0;
        updateAdminLogsBadgeUI();
        const mEl = document.getElementById('adminClearLogsMonth');
        if (mEl && !mEl.value) {
            mEl.value = new Date().toISOString().slice(0, 7);
        }
        const ySel = document.getElementById('adminClearLogsYear');
        if (ySel) {
            const years = new Set([String(new Date().getFullYear())]);
            readLocalAuditLogs().forEach(l => {
                if (l.timestamp && /^\d{4}/.test(l.timestamp)) years.add(l.timestamp.slice(0, 4));
            });
            const prevY = ySel.value;
            ySel.innerHTML = Array.from(years).sort().reverse().map(y => `<option value="${y}" ${y === prevY ? 'selected' : ''}>ปี ${y}</option>`).join('');
        }
        document.getElementById('adminAuditLogsModal')?.classList.remove('hidden');
        updateCloudBadgeUI();
        await renderAdminLogsModal(true);
    }

    async function previewLogSnapshot(logId) {
        const s = getSession();
        if (!s || s.role !== 'admin') return;
        const entry = readLocalAuditLogs().find(x => x.id === logId);
        if (!entry || typeof Swal === 'undefined') return;
        const d = (entry.details && typeof entry.details === 'object') ? entry.details : {};
        const beforeSnap = await loadSnapshotPayload(entry, 'before');
        const afterSnap = await loadSnapshotPayload(entry, 'after');
        const esc = escapeHtml;
        const fmtStats = (snap) => {
            if (!snap) return '<span class="text-slate-400">ไม่มีข้อมูล</span>';
            const st = computeFactoryAnalytics(snap);
            const txs = (snap.liquor_transactions || []).slice(-5).reverse();
            const txLines = txs.map(t => `<li class="truncate">• ${esc(t.date || '-')} | ${esc(t.type || '-')} | ถัง ${esc(t.tankId || '-')} (${(parseFloat(t.volume ?? t.vol ?? 0) || 0).toLocaleString()} L)</li>`).join('');
            return `
                <div class="font-black text-slate-800">${st.txCount} รายการ • ${st.totalVol.toLocaleString()} L</div>
                <div class="text-[10px] text-slate-500 mb-1">70°: ${st.v70.toLocaleString()} L | 40°: ${st.v40.toLocaleString()} L</div>
                ${txLines ? `<ul class="text-[10px] text-slate-600 space-y-0.5 mt-1 border-t pt-1">${txLines}</ul>` : '<div class="text-[10px] text-slate-400">ไม่มีรายการเดินบัญชี</div>'}
            `;
        };
        Swal.fire({
            title: `รายละเอียด Snapshot • ${esc(entry.target || '-')}`,
            width: 680,
            html: `
                <div class="text-left text-xs space-y-3">
                    <div class="p-3 rounded-xl bg-slate-50 border border-slate-200">
                        <div><b>เวลา:</b> ${esc((entry.timestamp || '').replace('T', ' ').slice(0, 19))}</div>
                        <div><b>ผู้ทำรายการ:</b> ${esc(entry.actor || '-')} | <b>กิจกรรม:</b> ${esc(d.actionLabel || entry.action)}</div>
                        <div><b>สรุป:</b> ${esc(d.summaryText || '-')}</div>
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div class="p-3 rounded-xl bg-amber-50/60 border border-amber-200">
                            <div class="text-[11px] font-black text-amber-800 mb-1">สถานะก่อนทำรายการ (Before)</div>
                            ${fmtStats(beforeSnap)}
                        </div>
                        <div class="p-3 rounded-xl bg-emerald-50/60 border border-emerald-200">
                            <div class="text-[11px] font-black text-emerald-800 mb-1">สถานะหลังทำรายการ (After)</div>
                            ${fmtStats(afterSnap)}
                        </div>
                    </div>
                </div>
            `,
            confirmButtonText: 'ปิดหน้าต่าง'
        });
    }

    function renderOnlineUsersModalBody() {
        const body = document.getElementById('onlineUsersModalBody');
        if (!body) return;
        const merged = { ...readLocalPresenceMap(), ...onlineUsersMap };
        const allEntries = Object.values(merged).sort((a, b) => {
            const onA = isUserConsideredOnline(a) ? 0 : 1;
            const onB = isUserConsideredOnline(b) ? 0 : 1;
            if (onA !== onB) return onA - onB;
            return String(a.username || '').localeCompare(String(b.username || ''));
        });
        if (!allEntries.length) {
            body.innerHTML = '<div class="py-6 text-center text-slate-400">ยังไม่มีข้อมูลผู้ใช้งานออนไลน์</div>';
            return;
        }
        body.innerHTML = allEntries.map(u => {
            const isOn = isUserConsideredOnline(u);
            const tStr = u.lastSeenAt ? u.lastSeenAt.replace('T', ' ').slice(0, 19) : '-';
            return `
                <div class="p-3 rounded-xl border ${isOn ? 'border-emerald-200 bg-emerald-50/50' : 'border-slate-200 bg-slate-50'} flex items-center justify-between gap-2">
                    <div class="min-w-0">
                        <div class="font-extrabold text-slate-800 truncate">${escapeHtml(u.displayName || u.username)} <span class="text-slate-400 font-semibold">(${escapeHtml(u.username)})</span></div>
                        <div class="text-[11px] text-slate-500">สิทธิ์: <b>${escapeHtml(u.role || 'factory')}</b> • คลังที่ดู: <b>${escapeHtml(u.activeFactory || u.username)}</b></div>
                    </div>
                    <div class="text-right flex-shrink-0">
                        ${isOn
                    ? '<span class="stockms-online-pill"><span class="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span> ออนไลน์</span>'
                    : '<span class="inline-flex px-2 py-0.5 rounded-full bg-slate-200 text-slate-600 text-[10px] font-bold">ออฟไลน์</span>'}
                        <div class="text-[10px] text-slate-400 mt-1">${escapeHtml(tStr)}</div>
                    </div>
                </div>
            `;
        }).join('');
    }

    function openOnlinePresenceAction() {
        const s = getSession();
        if (!s) return;
        const modal = document.getElementById('onlineUsersModal');
        if (modal) {
            renderOnlineUsersModalBody();
            modal.classList.remove('hidden');
            bringModalToFront(modal);
        }
    }

    // =========================================================================
    // 10B. 24-HOUR QC PENDING REMINDER ENGINE (TANK >= 95% REPRESENTATIVE SAMPLE)
    // =========================================================================
    let pendingQcModalTab = 'overdue'; // 'overdue' | 'waiting'
    let pendingQcCatFilter = 'ALL'; // 'ALL' | 'BLEND' | 'HIGH_70'

    function hasValidRepresentativeQc(qcData) {
        if (!qcData || typeof qcData !== 'object') return false;
        const keys = ['degree', 'ph', 'acid', 'aldehyde', 'fusel', 'turbidity'];
        return keys.some(k => {
            const v = qcData[k];
            if (v === null || v === undefined || String(v).trim() === '' || String(v).trim() === '-') return false;
            const n = parseFloat(v);
            return !isNaN(n) && n > 0;
        });
    }

    function resolveTxRecordedEpochMs(tx) {
        if (!tx) return 0;
        if (tx.createdAt) {
            const p = Date.parse(tx.createdAt);
            if (!isNaN(p) && p > 0) return p;
        }
        const rg = Number(tx.relatedGroup);
        if (!isNaN(rg) && rg > 1000000000000) return rg;
        const idNum = Number(tx.id);
        if (!isNaN(idNum) && idNum > 1000000000000) return idNum;
        const ds = normalizeDateBE(tx.date);
        if (/^\d{4}-\d{2}-\d{2}/.test(ds)) {
            const p = Date.parse(ds.slice(0, 10) + 'T08:00:00');
            if (!isNaN(p) && p > 0) return p;
        }
        return 0;
    }

    function formatDateThaiReadable(dateStr) {
        if (!dateStr) return '-';
        const norm = normalizeDateBE(String(dateStr).trim().slice(0, 10));
        const parts = norm.split('-');
        if (parts.length !== 3) return norm;
        const months = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
        const y = Number(parts[0]) + 543;
        const m = months[(Number(parts[1]) || 1) - 1] || parts[1];
        const d = Number(parts[2]) || parts[2];
        return `${d} ${m} ${y} (${norm})`;
    }

    function computePendingQcReminders(payload) {
        const p = payload || readWorkingPayload(getActiveFactoryId());
        const txs = Array.isArray(p.liquor_transactions) ? p.liquor_transactions : [];
        const customTanks = (Array.isArray(p.custom_tanks) && p.custom_tanks.length) ? p.custom_tanks : UNIFIED_DEFAULT_TANKS;
        const buildings = p.custom_buildings || UNIFIED_DEFAULT_BUILDINGS;
        const tankConfig = p.tank_config || {};

        const tankMap = {};
        customTanks.forEach(t => {
            const bType = t.type || (buildings[t.b] ? buildings[t.b].type : 'High');
            tankMap[t.id] = {
                id: t.id,
                cap: Number(t.cap) || 0,
                bType: isDefaultBlendingTank(t.id) ? '40Deg' : bType,
                vol: 0,
                lastIntakeOver95: null,
                anyQcInCurrentStack: false
            };
        });

        const sorted = [...txs].sort((a, b) => {
            const da = normalizeDateBE(a?.date || '').localeCompare(normalizeDateBE(b?.date || ''));
            if (da !== 0) return da;
            return (Number(a.id) || 0) - (Number(b.id) || 0);
        });

        sorted.forEach(tx => {
            const st = tankMap[tx.tankId];
            if (!st || st.cap <= 0) return;
            const cfgSt = tankConfig[tx.tankId]?.status;
            if (cfgSt === 'bonded' || cfgSt === 'repair') return;

            const typeU = String(tx.type || '').toUpperCase();
            const vol = parseFloat(tx.volume) || 0;
            if (typeU.includes('IN') || typeU === 'INITIAL_IN') {
                st.vol += vol;
                if (hasValidRepresentativeQc(tx.qcData)) {
                    st.anyQcInCurrentStack = true;
                }
                const ratio = st.vol / st.cap;
                const isBlendCategory = typeU === 'BLEND_IN';
                const isHighStorageCategory = st.bType === 'High' && (typeU === 'IN' || typeU === 'TRANSFER_IN' || typeU === 'INITIAL_IN');
                if (ratio >= 0.95 && (isBlendCategory || isHighStorageCategory)) {
                    st.lastIntakeOver95 = {
                        tx,
                        category: isBlendCategory ? 'BLEND' : 'HIGH_70',
                        fillPctAtTx: Number((ratio * 100).toFixed(1))
                    };
                }
            } else if (typeU.includes('OUT')) {
                st.vol = Math.max(0, st.vol - vol);
                if (st.vol < 0.001) {
                    st.vol = 0;
                    st.lastIntakeOver95 = null;
                    st.anyQcInCurrentStack = false;
                }
            }
        });

        const nowMs = Date.now();
        const items = [];
        Object.values(tankMap).forEach(st => {
            if (!st.lastIntakeOver95) return;
            const liveRatio = st.cap > 0 ? (st.vol / st.cap) : 0;
            if (liveRatio < 0.95) return; // Only full / >= 95% tanks require representative analysis
            const { tx, category } = st.lastIntakeOver95;
            if (hasValidRepresentativeQc(tx.qcData) || st.anyQcInCurrentStack) return;

            const recordedAtMs = resolveTxRecordedEpochMs(tx);
            const elapsedMs = recordedAtMs > 0 ? Math.max(0, nowMs - recordedAtMs) : 0;
            const elapsedHours = Math.floor(elapsedMs / 3600000);
            const isOverdue24h = elapsedMs >= 24 * 3600 * 1000;

            items.push({
                txId: tx.id,
                tx,
                tankId: st.id,
                cap: st.cap,
                liveVol: Math.round(st.vol),
                fillPct: Number((liveRatio * 100).toFixed(1)),
                category,
                categoryLabel: category === 'BLEND' ? `ถังปรุงสุรา (${tx.targetDegree || '40'}°)` : 'ถังเก็บบ่มดีกรีสูง (70°)',
                dateRaw: String(tx.date || '').slice(0, 10),
                dateFormatted: formatDateThaiReadable(tx.date),
                batch: tx.batch || '-',
                recordedAtMs,
                elapsedHours,
                isOverdue24h
            });
        });

        items.sort((a, b) => (a.recordedAtMs || 0) - (b.recordedAtMs || 0));
        const overdue = items.filter(x => x.isOverdue24h);
        const waiting = items.filter(x => !x.isOverdue24h);
        return {
            all: items,
            overdue,
            waiting,
            overdueTotal: overdue.length,
            overdueBlend: overdue.filter(x => x.category === 'BLEND').length,
            overdueHigh70: overdue.filter(x => x.category === 'HIGH_70').length,
            waitingTotal: waiting.length
        };
    }

    function refreshQcPendingReminders() {
        const s = getSession();
        if (!s) return null;
        const summary = computePendingQcReminders();

        const navBtn = document.getElementById('navBtnPendingQcReminder');
        const navBadge = document.getElementById('navPendingQcBadge');
        if (navBtn) {
            navBtn.classList.remove('hidden');
            navBtn.classList.add('inline-flex');
        }
        if (navBadge) {
            navBadge.textContent = String(summary.overdueTotal);
            navBadge.classList.toggle('hidden', summary.overdueTotal <= 0);
        }

        const kmBadge = document.getElementById('kmPendingQcBadge');
        if (kmBadge) {
            kmBadge.textContent = String(summary.overdueTotal);
            kmBadge.classList.toggle('hidden', summary.overdueTotal <= 0);
        }

        const modal = document.getElementById('qcPendingReminderModal');
        if (modal && !modal.classList.contains('hidden')) {
            renderPendingQcModalBody(summary);
        }
        return summary;
    }

    function renderPendingQcModalBody(explicitSummary) {
        const summary = explicitSummary || computePendingQcReminders();
        const sumRow = document.getElementById('qcPendingSummaryRow');
        const listEl = document.getElementById('qcPendingListBody');
        if (!sumRow || !listEl) return;

        sumRow.innerHTML = `
            <div class="p-3 rounded-2xl bg-rose-50 border border-rose-200">
                <div class="text-[10px] font-bold text-rose-600 uppercase">ค้างกรอกเกิน 24 ชม. (ทั้งหมด)</div>
                <div class="text-xl font-black text-rose-700 mt-0.5 tabular-nums">${summary.overdueTotal} รายการ</div>
            </div>
            <div class="p-3 rounded-2xl bg-fuchsia-50 border border-fuchsia-200">
                <div class="text-[10px] font-bold text-fuchsia-700 uppercase">ถังปรุงสุรา ≥95% (เกิน 24 ชม.)</div>
                <div class="text-xl font-black text-fuchsia-800 mt-0.5 tabular-nums">${summary.overdueBlend} รายการ</div>
            </div>
            <div class="p-3 rounded-2xl bg-emerald-50 border border-emerald-200">
                <div class="text-[10px] font-bold text-emerald-700 uppercase">ถังเก็บบ่ม 70° ≥95% (เกิน 24 ชม.)</div>
                <div class="text-xl font-black text-emerald-800 mt-0.5 tabular-nums">${summary.overdueHigh70} รายการ</div>
            </div>
        `;

        const overBtn = document.getElementById('qcRemTabOverdue');
        const waitBtn = document.getElementById('qcRemTabWaiting');
        if (overBtn && waitBtn) {
            overBtn.textContent = `เกิน 24 ชม. (${summary.overdueTotal})`;
            waitBtn.textContent = `รอครบ 24 ชม. (${summary.waitingTotal})`;
            overBtn.className = pendingQcModalTab === 'overdue'
                ? 'px-3 py-1.5 rounded-xl bg-rose-600 text-white text-xs font-extrabold shadow-xs'
                : 'px-3 py-1.5 rounded-xl bg-slate-100 text-slate-600 text-xs font-bold';
            waitBtn.className = pendingQcModalTab === 'waiting'
                ? 'px-3 py-1.5 rounded-xl bg-amber-500 text-white text-xs font-extrabold shadow-xs'
                : 'px-3 py-1.5 rounded-xl bg-slate-100 text-slate-600 text-xs font-bold';
        }

        document.querySelectorAll('[data-qcrem-cat]').forEach(btn => {
            const c = btn.getAttribute('data-qcrem-cat');
            btn.classList.toggle('ring-2', c === pendingQcCatFilter);
            btn.classList.toggle('ring-offset-1', c === pendingQcCatFilter);
            btn.classList.toggle('ring-slate-500', c === pendingQcCatFilter);
        });

        const baseList = pendingQcModalTab === 'waiting' ? summary.waiting : summary.overdue;
        const filtered = baseList.filter(it => pendingQcCatFilter === 'ALL' || it.category === pendingQcCatFilter);

        if (!filtered.length) {
            listEl.innerHTML = `<div class="py-8 text-center text-slate-400 font-bold border border-dashed border-slate-200 rounded-2xl">${pendingQcModalTab === 'overdue' ? 'ไม่มีรายการค้างกรอกผลวิเคราะห์ QC ที่เกิน 24 ชั่วโมงแล้ว' : 'ไม่มีถัง ≥95% ที่อยู่ระหว่างรอผล Lab < 24 ชั่วโมง'}</div>`;
            return;
        }

        listEl.innerHTML = filtered.map(it => {
            const catCls = it.category === 'BLEND'
                ? 'bg-fuchsia-100 text-fuchsia-800 border-fuchsia-300'
                : 'bg-emerald-100 text-emerald-800 border-emerald-300';
            const days = Math.floor(it.elapsedHours / 24);
            const hrs = it.elapsedHours % 24;
            const elapsedText = days > 0 ? `${days} วัน ${hrs} ชม.` : `${it.elapsedHours} ชม.`;
            return `
                <div onclick="window.StockMSUI.openQuickQcEntryModal('${escapeHtml(String(it.txId))}')" class="p-3.5 rounded-2xl border ${it.isOverdue24h ? 'border-rose-200 bg-rose-50/40 hover:bg-rose-50' : 'border-amber-200 bg-amber-50/40 hover:bg-amber-50'} transition cursor-pointer flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div class="space-y-1 min-w-0">
                        <div class="flex flex-wrap items-center gap-1.5">
                            <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold border ${catCls}">${escapeHtml(it.categoryLabel)}</span>
                            <span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-slate-800 text-white">ถัง ${escapeHtml(it.tankId)}</span>
                            <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-blue-100 text-blue-800">${it.fillPct}% (${it.liveVol.toLocaleString()} / ${it.cap.toLocaleString()} L)</span>
                        </div>
                        <div class="text-slate-700 font-bold">วันเดือนปีที่ทำรายการ: <span class="text-indigo-700 font-black">${escapeHtml(it.dateFormatted)}</span> • Batch: <b>${escapeHtml(it.batch)}</b></div>
                        <div class="text-[11px] text-slate-500">รอผล Lab มาแล้ว <b class="${it.isOverdue24h ? 'text-rose-600' : 'text-amber-600'}">${elapsedText}</b> • รายการ: ${escapeHtml(it.tx.type || '-')}</div>
                    </div>
                    <button type="button" onclick="event.stopPropagation(); window.StockMSUI.openQuickQcEntryModal('${escapeHtml(String(it.txId))}')" class="px-3.5 py-2 rounded-xl bg-gradient-to-r from-indigo-600 to-blue-600 hover:from-indigo-700 hover:to-blue-700 text-white font-extrabold text-xs shadow-sm whitespace-nowrap flex items-center justify-center gap-1.5">
                        <i class="fas fa-edit"></i> กรอกผลวิเคราะห์ทันที
                    </button>
                </div>
            `;
        }).join('');
    }

    function openQcPendingReminderModal() {
        const s = getSession();
        if (!s) return;
        const modal = document.getElementById('qcPendingReminderModal');
        if (!modal) return;
        const summary = refreshQcPendingReminders();
        pendingQcModalTab = (summary.overdueTotal === 0 && summary.waitingTotal > 0) ? 'waiting' : 'overdue';
        renderPendingQcModalBody(summary);
        modal.classList.remove('hidden');
        bringModalToFront(modal);
    }

    function switchPendingQcTab(tab) {
        pendingQcModalTab = tab === 'waiting' ? 'waiting' : 'overdue';
        renderPendingQcModalBody();
    }

    function setPendingQcCatFilter(cat) {
        pendingQcCatFilter = ['BLEND', 'HIGH_70'].includes(cat) ? cat : 'ALL';
        renderPendingQcModalBody();
    }

    async function openQuickQcEntryModal(txIdRaw) {
        if (isReadOnlySession()) {
            notifyReadOnlyBlocked();
            return;
        }
        if (typeof Swal === 'undefined') return;
        const fId = getActiveFactoryId();
        const payload = readWorkingPayload(fId);
        const txs = Array.isArray(payload.liquor_transactions) ? payload.liquor_transactions : [];
        const txIdx = txs.findIndex(t => String(t.id) === String(txIdRaw));
        if (txIdx < 0) {
            Swal.fire('ไม่พบรายการ', 'ไม่พบ Transaction ที่ต้องการกรอกผล QC ในคลังปัจจุบัน', 'error');
            return;
        }
        const tx = txs[txIdx];
        const prevQc = tx.qcData || {};

        const { value: qcValues } = await Swal.fire({
            title: `กรอกผลวิเคราะห์ QC • ถัง ${escapeHtml(tx.tankId || '-')}`,
            width: 560,
            html: `
                <div class="text-left text-xs space-y-3">
                    <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
                        <div><b>วันเดือนปีที่ทำรายการ:</b> ${escapeHtml(formatDateThaiReadable(tx.date))}</div>
                        <div><b>ประเภท:</b> ${escapeHtml(tx.type || '-')} • <b>Batch:</b> ${escapeHtml(tx.batch || '-')} • <b>ปริมาตร:</b> ${(parseFloat(tx.volume) || 0).toLocaleString()} L</div>
                    </div>
                    <div class="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                        <div><label class="block text-[10px] font-bold text-slate-500 mb-1">ดีกรีแอลกอฮอล์ (°)</label><input id="qqc_deg" type="number" step="0.01" class="w-full px-2.5 py-2 border border-slate-300 rounded-xl font-bold" value="${escapeHtml(prevQc.degree ?? '')}" placeholder="${tx.type === 'BLEND_IN' ? (tx.targetDegree || '40.0') : '70.0'}"></div>
                        <div><label class="block text-[10px] font-bold text-slate-500 mb-1">ค่า pH</label><input id="qqc_ph" type="number" step="0.01" class="w-full px-2.5 py-2 border border-slate-300 rounded-xl font-bold" value="${escapeHtml(prevQc.ph ?? '')}" placeholder="4.50"></div>
                        <div><label class="block text-[10px] font-bold text-slate-500 mb-1">ค่ากรดรวม (% Acid)</label><input id="qqc_acid" type="number" step="0.0001" class="w-full px-2.5 py-2 border border-slate-300 rounded-xl font-bold" value="${escapeHtml(prevQc.acid ?? '')}" placeholder="0.025"></div>
                        <div><label class="block text-[10px] font-bold text-slate-500 mb-1">แอลดีไฮด์ (mg/L)</label><input id="qqc_ald" type="number" step="0.01" class="w-full px-2.5 py-2 border border-slate-300 rounded-xl font-bold" value="${escapeHtml(prevQc.aldehyde ?? '')}" placeholder="30"></div>
                        <div><label class="block text-[10px] font-bold text-slate-500 mb-1">ฟิวเซลออยล์ (mg/L)</label><input id="qqc_fus" type="number" step="1" class="w-full px-2.5 py-2 border border-slate-300 rounded-xl font-bold" value="${escapeHtml(prevQc.fusel ?? '')}" placeholder="1500"></div>
                        <div><label class="block text-[10px] font-bold text-slate-500 mb-1">ความขุ่น (NTU)</label><input id="qqc_tur" type="number" step="0.01" class="w-full px-2.5 py-2 border border-slate-300 rounded-xl font-bold" value="${escapeHtml(prevQc.turbidity ?? '')}" placeholder="0.50"></div>
                    </div>
                </div>
            `,
            showCancelButton: true,
            confirmButtonColor: '#2563eb',
            confirmButtonText: '<i class="fas fa-save mr-1"></i> บันทึกผลวิเคราะห์ QC',
            cancelButtonText: 'ยกเลิก',
            preConfirm: () => {
                const qc = {
                    degree: document.getElementById('qqc_deg').value.trim(),
                    ph: document.getElementById('qqc_ph').value.trim(),
                    acid: document.getElementById('qqc_acid').value.trim(),
                    aldehyde: document.getElementById('qqc_ald').value.trim(),
                    fusel: document.getElementById('qqc_fus').value.trim(),
                    turbidity: document.getElementById('qqc_tur').value.trim()
                };
                if (!hasValidRepresentativeQc(qc)) {
                    Swal.showValidationMessage('กรุณากรอกค่าผลวิเคราะห์อย่างน้อย 1 รายการ (เช่น Degree / pH)');
                    return false;
                }
                return qc;
            }
        });

        if (!qcValues) return;

        // Persist to localStorage, sync host in-memory lexical `transactions` via reloadAllStorageData(), then trigger saveData()
        const beforeSnap = clonePayloadSnapshot(readTenantLocalPayload(fId));
        txs[txIdx].qcData = qcValues;
        localStorage.setItem('liquor_transactions', JSON.stringify(txs));
        if (typeof window.reloadAllStorageData === 'function') {
            window.reloadAllStorageData();
        }

        if (typeof window.saveData === 'function' && window.saveData.__stockmsWrapped) {
            window.saveData();
        } else {
            const nextPayload = readWorkingPayload(fId);
            nextPayload.initialized = true;
            writeTenantLocalPayload(fId, nextPayload);
            scheduleCloudSync();
            await recordWorkspaceChangeLog(fId, beforeSnap, nextPayload);
        }

        triggerHostPageReload();
        refreshMobileShellData();
        refreshQcPendingReminders();
        Swal.fire('บันทึกผลวิเคราะห์สำเร็จ!', `อัปเดตผลตรวจ QC ของถัง ${tx.tankId} เรียบร้อยแล้ว`, 'success');
    }

    async function renderAuthHeaderControls() {
        const session = getSession();
        if (!session) return;

        const activeFactory = getActiveFactoryId();
        const isAdmin = isAdminSession(session);
        const isPrimaryAdmin = isPrimaryAdminSession(session);
        const isManager = isManagerSession(session);
        const canMultiView = canViewAllFactories(session);

        const navName = document.getElementById('navUserName');
        if (navName) {
            if (isAdmin) {
                navName.textContent = `Admin (${session.username}) → ${activeFactory}`;
            } else if (isManager) {
                navName.textContent = `ผู้จัดการกลุ่ม (${session.username} • ดูอย่างเดียว) → ${activeFactory}`;
            } else {
                navName.textContent = `${session.displayName || session.username} (${session.username})`;
            }
        }

        const setVisible = (ids, show, flex) => {
            ids.forEach(id => {
                const el = document.getElementById(id);
                if (!el) return;
                if (show) {
                    el.classList.remove('hidden');
                    if (flex) el.classList.add('flex');
                } else {
                    el.classList.add('hidden');
                    if (flex) el.classList.remove('flex');
                }
            });
        };
        // Multi-factory switcher & comparison (Admin + Group Manager)
        setVisible(['stockmsHeaderAdminGroup', 'navAdminFactoryWrap', 'navBtnAdminCompare', 'kmAdminSwitchBar'], canMultiView, true);
        setVisible(['kmBtnAdminCompare'], canMultiView, false);
        // Database Quota monitor: STRICTLY primary ID 'admin' ONLY
        setVisible(['navBtnAdminQuota'], isPrimaryAdmin, true);
        setVisible(['kmBtnAdminQuota'], isPrimaryAdmin, false);
        // Admin-only management tools (Users, Logs/Rollback, Import JSON)
        setVisible(['navBtnAdminLogs', 'navBtnAdminUsers', 'navBtnImportJson'], isAdmin, true);
        setVisible(['kmBtnAdminUsers', 'kmBtnAdminLogs', 'kmBtnImportJson', 'btnFirstTimeImport'], isAdmin, false);

        // Dynamically align compare & group labels for Manager vs Primary Admin
        const navGroupLbl = document.querySelector('#stockmsHeaderAdminGroup .stockms-nav-group-label');
        if (navGroupLbl) navGroupLbl.textContent = isManager ? 'ผู้จัดการ' : 'ผู้ดูแล';
        const navCmpBtn = document.getElementById('navBtnAdminCompare');
        if (navCmpBtn) navCmpBtn.title = isPrimaryAdmin ? 'เปรียบเทียบทุกโรงงาน & คำแนะนำ' : 'เปรียบเทียบข้อมูลทุกโรงงานในกลุ่ม';
        const kmCmpBtn = document.getElementById('kmBtnAdminCompare');
        if (kmCmpBtn) {
            const span = kmCmpBtn.querySelector('span');
            if (span) span.innerHTML = isPrimaryAdmin
                ? '<i class="fas fa-balance-scale-right text-purple-600 w-4"></i> เปรียบเทียบทุกโรงงาน &amp; คำแนะนำ'
                : '<i class="fas fa-balance-scale-right text-purple-600 w-4"></i> เปรียบเทียบข้อมูลทุกโรงงานในกลุ่ม';
        }

        applyReadOnlyModeUI();
        updateQuotaPillUI();
        updateAdminLogsBadgeUI();
        renderOnlinePresenceUI();
        refreshQcPendingReminders();
        refreshFilterPaperBadges();

        if (canMultiView) {
            const factories = await loadAccessibleFactoriesList();
            const optionsHtml = factories.map(u => `<option value="${escapeHtml(u.username)}" ${u.username === activeFactory ? 'selected' : ''}>${escapeHtml(u.displayName || u.username)} (${escapeHtml(u.username)})</option>`).join('');
            ['navAdminFactorySelect', 'kmAdminFactorySelect'].forEach(selId => {
                const sel = document.getElementById(selId);
                if (sel) sel.innerHTML = optionsHtml;
            });
        }
        updateCloudBadgeUI();
    }

    // =========================================================================
    // 11. KOSMATE MOBILE SHELL DATA & INTERACTION CONTROLLER
    // =========================================================================
    function isDashboardPage() {
        return /dashboard\.html/i.test(window.location.pathname) || !!document.getElementById('btnQcHeaderMonitor');
    }

    function refreshMobileShellData() {
        const session = getSession();
        if (!session) return;

        const factoryId = getActiveFactoryId();
        const payload = readWorkingPayload(factoryId);
        const analytics = computeFactoryAnalytics(payload);

        const gTitle = document.getElementById('kmGreetingTitle');
        if (gTitle) {
            gTitle.textContent = session.role === 'admin'
                ? 'สวัสดี, Admin 👋'
                : (session.role === 'manager'
                    ? `สวัสดี, ${session.displayName || 'ผู้จัดการกลุ่ม'} 👋`
                    : `สวัสดี, ${payload.factoryName || factoryId} 👋`);
        }
        const fSub = document.getElementById('kmFactorySub');
        if (fSub) {
            fSub.textContent = session.role === 'admin'
                ? `กำลังดู: ${factoryId}`
                : (session.role === 'manager'
                    ? `โหมดดูอย่างเดียว: ${factoryId}`
                    : factoryId);
        }

        const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
        setTxt('kmHeroTotalVol', `${analytics.totalVol.toLocaleString()} L`);
        setTxt('kmHeroTotalCap', `${analytics.totalCap.toLocaleString()} L`);
        setTxt('kmHeroUtilPct', `${analytics.utilizationPct}%`);
        setTxt('kmPill70', `${analytics.v70.toLocaleString()} L`);
        setTxt('kmPill40', `${analytics.v40.toLocaleString()} L`);
        setTxt('kmPillLow', `${analytics.vLowOther.toLocaleString()} L`);
        const prog = document.getElementById('kmHeroProgress');
        if (prog) prog.style.width = `${Math.min(100, analytics.utilizationPct)}%`;
        refreshFilterPaperBadges();

        const qcBadge = document.getElementById('kmQcBadge');
        if (qcBadge) {
            qcBadge.textContent = analytics.qcIssues;
            qcBadge.classList.toggle('hidden', analytics.qcIssues <= 0);
        }

        // Profile info
        setTxt('kmProfileAvatar', (session.username || 'S').slice(0, 2).toUpperCase());
        setTxt('kmProfileName', session.displayName || session.username);
        setTxt('kmProfileMeta', `Username: ${session.username} • Role: ${session.role.toUpperCase()}`);
        setTxt('kmProfileFactoryBadge', `คลังที่ใช้งาน: ${factoryId} (${analytics.totalVol.toLocaleString()} L)`);

        const onDash = isDashboardPage();
        const crossLink = document.getElementById('kmCrossPageLink');
        const crossLabel = document.getElementById('kmCrossPageLabel');
        if (crossLink && crossLabel) {
            crossLink.href = onDash ? 'index.html' : 'dashboard.html';
            crossLabel.textContent = onDash ? 'เปิดหน้าจัดการคลัง (Stock Control)' : 'เปิด Executive Dashboard';
        }

        // Render 8 Quick Action Buttons (KosMate 4x2 Pastel Squircle Grid)
        const grid = document.getElementById('kmQuickGrid');
        if (grid) {
            const ro = isReadOnlySession(session);
            const canMulti = canViewAllFactories(session);
            const items = onDash ? [
                { label: 'ผังคลัง & ถัง', icon: 'fa-th', bg: '#dcfce7', color: '#15803d', fn: "window.StockMSUI.switchMobileTab('tanks')" },
                { label: 'QC Dashboard', icon: 'fa-microscope', bg: '#dbeafe', color: '#1d4ed8', fn: "window.StockMSUI.triggerQCAction()" },
                ro
                    ? { label: 'ดูสต็อกคลัง', icon: 'fa-warehouse', bg: '#fef3c7', color: '#b45309', fn: "window.StockMSUI.navigateSeamlessly('index.html')" }
                    : { label: 'บันทึกรับ-จ่าย', icon: 'fa-plus-circle', bg: '#fef3c7', color: '#b45309', fn: "window.StockMSUI.navigateSeamlessly('index.html')" },
                { label: ro ? 'ประวัติคลัง' : 'จัดการคลัง', icon: 'fa-tasks', bg: '#ede9fe', color: '#6d28d9', fn: "window.StockMSUI.navigateSeamlessly('index.html')" },
                { label: 'กราฟครบกำหนด', icon: 'fa-chart-bar', bg: '#ffe4e6', color: '#be123c', fn: "window.StockMSUI.switchMobileTab('reports')" },
                { label: 'รีเฟรชข้อมูล', icon: 'fa-sync-alt', bg: '#ffedd5', color: '#c2410c', fn: "if(typeof updateAllData==='function') updateAllData();" },
                { label: 'มุมมองเต็มหน้า', icon: 'fa-desktop', bg: '#ccfbf1', color: '#0f766e', fn: "toggleMobileAppLayout(true)" },
                { label: canMulti ? 'เทียบทุกโรงงาน' : 'บัญชี/สำรอง', icon: canMulti ? 'fa-balance-scale-right' : 'fa-user-shield', bg: '#f1f5f9', color: '#334155', fn: canMulti ? "window.StockMSUI.openAdminCompareModal()" : "window.StockMSUI.switchMobileTab('profile')" }
            ] : [
                { label: 'ผังถังสุรา', icon: 'fa-th', bg: '#dcfce7', color: '#15803d', fn: "if(typeof openStockLayout==='function') openStockLayout();" },
                { label: 'QC Dashboard', icon: 'fa-microscope', bg: '#dbeafe', color: '#1d4ed8', fn: "window.StockMSUI.triggerQCAction()" },
                ro
                    ? { label: 'ประวัติรับ-จ่าย', icon: 'fa-list', bg: '#fef3c7', color: '#b45309', fn: "window.StockMSUI.openFullHistoryView()" }
                    : { label: 'บันทึกรับ-จ่าย', icon: 'fa-exchange-alt', bg: '#fef3c7', color: '#b45309', fn: "window.StockMSUI.openTransactionEntry()" },
                { label: 'กระดาษกรอง', icon: 'fa-filter', bg: '#cffafe', color: '#0e7490', fn: "window.StockMSUI.openFilterPaperModal()" },
                { label: 'รายงานประจำวัน', icon: 'fa-file-alt', bg: '#ffe4e6', color: '#be123c', fn: "if(typeof openDailyReport==='function') openDailyReport();" },
                ro
                    ? { label: 'มุมมองเต็มหน้า', icon: 'fa-desktop', bg: '#ffedd5', color: '#c2410c', fn: "toggleMobileAppLayout(true)" }
                    : { label: 'ตั้งค่าระบบ/ถัง', icon: 'fa-cogs', bg: '#ffedd5', color: '#c2410c', fn: "if(typeof openMasterSettingsModal==='function') openMasterSettingsModal();" },
                { label: 'Audit Trail', icon: 'fa-search-location', bg: '#ede9fe', color: '#6d28d9', fn: "if(typeof openAuditReport==='function') openAuditReport();" },
                { label: canMulti ? 'เทียบทุกโรงงาน' : 'สำรองข้อมูล', icon: canMulti ? 'fa-balance-scale-right' : 'fa-database', bg: '#f1f5f9', color: '#334155', fn: canMulti ? "window.StockMSUI.openAdminCompareModal()" : "window.StockMSUI.switchMobileTab('profile')" }
            ];
            grid.innerHTML = items.map(it => `
                <button type="button" class="kosmate-quick-item" onclick="${it.fn}">
                    <div class="kosmate-squircle" style="background:${it.bg};color:${it.color};">
                        <i class="fas ${it.icon}"></i>
                    </div>
                    <span class="kosmate-quick-label">${escapeHtml(it.label)}</span>
                </button>
            `).join('');
        }

        // Render Top 5 Latest Transactions
        renderMobileTankMatrix(payload);
        const listEl = document.getElementById('kmRecentTxList');
        if (listEl) {
            const latest = [...(payload.liquor_transactions || [])].sort((a, b) => (b.id || 0) - (a.id || 0)).slice(0, 5);
            if (!latest.length) {
                listEl.innerHTML = `<div class="py-5 text-center text-xs text-slate-400">ยังไม่มีรายการเคลื่อนไหวสุรา</div>`;
            } else {
                listEl.innerHTML = latest.map(tx => {
                    const isIn = tx.type && tx.type.includes('IN');
                    const isBlend = tx.type && tx.type.includes('BLEND');
                    const isTrf = tx.type && tx.type.includes('TRANSFER');
                    const pillCls = isBlend
                        ? 'bg-fuchsia-100 text-fuchsia-700 dark:bg-fuchsia-950/70 dark:text-fuchsia-300'
                        : (isIn ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300'
                            : (isTrf ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-300'
                                : 'bg-blue-100 text-blue-700 dark:bg-blue-950/70 dark:text-blue-300'));
                    const iconCls = isIn ? 'fa-arrow-down text-emerald-600 bg-emerald-50' : (isBlend ? 'fa-flask text-fuchsia-600 bg-fuchsia-50' : 'fa-arrow-up text-blue-600 bg-blue-50');
                    const volNum = parseFloat(tx.volume) || 0;
                    return `
                        <div class="kosmate-tx-row">
                            <div class="flex items-center gap-2.5 min-w-0">
                                <div class="w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0 ${iconCls}"><i class="fas ${iconCls.split(' ')[0]} text-xs"></i></div>
                                <div class="min-w-0">
                                    <div class="text-xs font-extrabold text-slate-800 dark:text-slate-100 truncate">ถัง ${escapeHtml(tx.tankId)}</div>
                                    <div class="text-[10px] text-slate-400 truncate">${escapeHtml(tx.date)} ${tx.batch ? '• ' + escapeHtml(tx.batch) : ''}</div>
                                </div>
                            </div>
                            <div class="text-right flex-shrink-0">
                                <span class="px-2 py-0.5 rounded-full text-[9px] font-extrabold ${pillCls}">${escapeHtml(tx.type)}</span>
                                <div class="text-xs font-black text-slate-800 dark:text-slate-100 tabular-nums mt-0.5">${volNum.toLocaleString(undefined, { maximumFractionDigits: 1 })} L</div>
                            </div>
                        </div>
                    `;
                }).join('');
            }
        }
    }

    function computePerTankLiveMap(payload) {
        const customTanks = (Array.isArray(payload.custom_tanks) && payload.custom_tanks.length) ? payload.custom_tanks : UNIFIED_DEFAULT_TANKS;
        const buildings = payload.custom_buildings || UNIFIED_DEFAULT_BUILDINGS;
        const txs = Array.isArray(payload.liquor_transactions) ? payload.liquor_transactions : [];
        const map = {};
        customTanks.forEach(t => {
            const bType = t.type || (buildings[t.b] ? buildings[t.b].type : 'High');
            map[t.id] = { id: t.id, b: t.b, cap: Number(t.cap) || 0, vol: 0, type: isDefaultBlendingTank(t.id) ? '40Deg' : bType, layers: [] };
        });
        [...txs].sort((a, b) => {
            const da = normalizeDateBE(a?.date || '');
            const db = normalizeDateBE(b?.date || '');
            if (da !== db) return da.localeCompare(db);
            return (Number(a.id) || 0) - (Number(b.id) || 0);
        }).forEach(tx => {
            const t = map[tx.tankId];
            if (!t) return;
            const vol = parseFloat(tx.volume) || 0;
            const tu = String(tx.type || '').toUpperCase();
            if (tu.includes('IN')) {
                t.vol += vol;
                t.layers.push({ date: tx.date, vol, targetDegree: tx.targetDegree || null });
            } else if (tu.includes('OUT')) {
                let rem = vol;
                t.vol = Math.max(0, t.vol - rem);
                while (rem > 0.001 && t.layers.length) {
                    if (t.layers[0].vol > rem + 0.001) { t.layers[0].vol -= rem; rem = 0; }
                    else { rem -= t.layers[0].vol; t.layers.shift(); }
                }
            }
        });
        return map;
    }

    function setMobileTankFilter(bKey) {
        kmTankMatrixBuilding = bKey || 'ALL';
        const s = getSession();
        if (!s) return;
        renderMobileTankMatrix(readWorkingPayload(getActiveFactoryId()));
    }

    function renderMobileTankMatrix(payload) {
        const grid = document.getElementById('kmMobileTankGrid');
        if (!grid) return;

        const customTanks = (Array.isArray(payload.custom_tanks) && payload.custom_tanks.length) ? payload.custom_tanks : UNIFIED_DEFAULT_TANKS;
        const tankConfig = payload.tank_config || {};
        const buildings = payload.custom_buildings || UNIFIED_DEFAULT_BUILDINGS;
        const degreeGroups = normalizeDegreeGroups(payload.custom_degree_groups);
        if (kmTankMatrixBuilding !== 'ALL' && !buildings[kmTankMatrixBuilding]) {
            kmTankMatrixBuilding = 'ALL';
        }

        const pillsWrap = document.getElementById('kmTankFilterPills');
        if (pillsWrap) {
            const bKeys = Object.keys(buildings);
            const activeCls = 'px-2 py-0.5 rounded-lg text-[10px] font-bold bg-slate-800 text-white';
            const idleCls = 'px-2 py-0.5 rounded-lg text-[10px] font-bold bg-slate-100 text-slate-600';
            pillsWrap.innerHTML = `<button type="button" onclick="window.StockMSUI.setMobileTankFilter('ALL')" data-km-b="ALL" class="${kmTankMatrixBuilding === 'ALL' ? activeCls : idleCls}">ทั้งหมด</button>` +
                bKeys.map(k => `<button type="button" onclick="window.StockMSUI.setMobileTankFilter('${escapeHtml(k)}')" data-km-b="${escapeHtml(k)}" class="${kmTankMatrixBuilding === k ? activeCls : idleCls}">${escapeHtml(buildings[k]?.name || k)}</button>`).join('');
        }

        const liveMap = computePerTankLiveMap(payload);
        const filtered = customTanks
            .filter(t => kmTankMatrixBuilding === 'ALL' || t.b === kmTankMatrixBuilding)
            .sort((a, b) => String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));

        const subEl = document.getElementById('kmTankMatrixSubtitle');
        if (subEl) subEl.textContent = `แสดง ${filtered.length} ถัง • แตะที่ถังเพื่อเปิดผังคลัง / ประวัติ`;

        const now = Date.now();
        grid.innerHTML = filtered.map(t => {
            const st = liveMap[t.id] || { vol: 0, cap: t.cap, layers: [] };
            const cfgStatus = tankConfig[t.id]?.status;
            const pct = t.cap > 0 ? Math.min(100, (st.vol / t.cap) * 100) : 0;
            const tGroup = StockMSDegreeGroupsEngine.resolveTankGroup(t, buildings, degreeGroups);
            const lastLayerDeg = st.layers.length && st.layers[st.layers.length - 1]?.targetDegree ? String(st.layers[st.layers.length - 1].targetDegree) : null;
            const effGroup = lastLayerDeg ? StockMSDegreeGroupsEngine.getByIdOrDegree(lastLayerDeg, degreeGroups) : tGroup;
            const degLabel = effGroup.degreeKey;
            const ageReq = Math.max(0, Number(effGroup.agingDays) || 7);
            const isReady = st.layers.some(l => {
                const d = Date.parse(normalizeDateBE(l.date || ''));
                return d > 0 && ((now - d) / 86400000) >= ageReq;
            });

            let barCls = effGroup.category === 'raw' ? 'bg-emerald-500' : 'bg-amber-500';
            let statusDot = st.vol > 0 ? (isReady ? 'bg-emerald-500' : 'bg-amber-400') : 'bg-slate-300';
            if (cfgStatus === 'repair') { barCls = 'bg-rose-400'; statusDot = 'bg-rose-500'; }
            else if (cfgStatus === 'bonded') { barCls = 'bg-purple-400'; statusDot = 'bg-purple-500'; }

            const clickAction = !isDashboardPage() && typeof window.openStockLayout === 'function'
                ? 'openStockLayout()'
                : "window.StockMSUI.switchMobileTab('tanks')";

            return `
                <button type="button" onclick="${clickAction}" class="km-tank-tile" title="ถัง ${escapeHtml(t.id)}">
                    <div class="flex items-center justify-between gap-1 mb-1">
                        <span class="text-[10px] font-black text-slate-800 truncate">${escapeHtml(t.id)}</span>
                        <span class="w-1.5 h-1.5 rounded-full flex-shrink-0 ${statusDot}"></span>
                    </div>
                    <div class="w-full h-1.5 bg-slate-200/80 rounded-full overflow-hidden mb-1">
                        <div class="h-full ${barCls}" style="width:${pct.toFixed(0)}%"></div>
                    </div>
                    <div class="flex items-center justify-between text-[9px] font-bold tabular-nums">
                        <span class="${st.vol > 0 ? 'text-slate-800' : 'text-slate-400'}">${Math.round(st.vol).toLocaleString()}</span>
                        <span class="text-slate-400">${degLabel}°</span>
                    </div>
                </button>
            `;
        }).join('');
    }

    function switchMobileTab(tabName) {
        currentMobileTab = tabName;
        document.querySelectorAll('.kosmate-nav-item').forEach(b => {
            b.classList.toggle('active', b.getAttribute('data-km-tab') === tabName);
        });
        const v10IdxMap = { home: 0, tanks: 1, reports: 2, profile: 3 };
        const idx = v10IdxMap[tabName] ?? 0;
        const indicator = document.getElementById('kmGlassyTabIndicator');
        if (indicator) {
            indicator.style.transform = `translateX(${idx * 100}%)`;
        }
        document.querySelectorAll('.km-glassy-tab-btn').forEach(b => {
            b.classList.toggle('active', b.getAttribute('data-km-v10-tab') === tabName);
        });

        const paneHome = document.getElementById('kmPaneHome');
        const paneProfile = document.getElementById('kmPaneProfile');
        const returnBar = document.getElementById('kmClassicReturnBar');

        if (tabName === 'home') {
            document.body.classList.add('kosmate-tab-active');
            paneHome?.classList.remove('hidden');
            paneProfile?.classList.add('hidden');
            returnBar?.classList.add('hidden');
            window.scrollTo({ top: 0, behavior: 'smooth' });
        } else if (tabName === 'profile') {
            document.body.classList.add('kosmate-tab-active');
            paneHome?.classList.add('hidden');
            paneProfile?.classList.remove('hidden');
            returnBar?.classList.add('hidden');
            window.scrollTo({ top: 0, behavior: 'smooth' });
        } else {
            // 'tanks' or 'reports': reveal main app content below returnBar and scroll to relevant section
            document.body.classList.remove('kosmate-tab-active');
            paneHome?.classList.add('hidden');
            paneProfile?.classList.add('hidden');
            returnBar?.classList.remove('hidden');
            if (tabName === 'tanks') {
                if (typeof window.openStockLayout === 'function' && !isDashboardPage()) {
                    window.openStockLayout();
                } else {
                    const target = document.querySelector('#heatmapContainer, #tankHeatmapContainer, #dashboardGrid, main');
                    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }
            } else if (tabName === 'reports') {
                const target = document.getElementById('transactionTableBody')?.closest('.glass-card')
                    || document.getElementById('forecastChart')?.closest('.glass-card')
                    || document.querySelector('main');
                target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
        }
    }

    function openTransactionEntry() {
        if (isReadOnlySession()) {
            notifyReadOnlyBlocked();
            return;
        }
        if (isDashboardPage()) {
            navigateSeamlessly('index.html#new-tx');
            return;
        }
        document.body.classList.remove('kosmate-tab-active');
        document.getElementById('kmPaneHome')?.classList.add('hidden');
        document.getElementById('kmPaneProfile')?.classList.add('hidden');
        document.getElementById('kmClassicReturnBar')?.classList.remove('hidden');
        document.getElementById('transactionForm')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function triggerDailyReportAction() {
        if (!isDashboardPage() && typeof window.openDailyReport === 'function') {
            window.openDailyReport();
        } else {
            navigateSeamlessly('index.html#daily-report');
        }
    }

    function triggerStockLayoutAction() {
        if (!isDashboardPage() && typeof window.openStockLayout === 'function') {
            window.openStockLayout();
        } else {
            navigateSeamlessly('index.html#stock-layout');
        }
    }

    function setRadialHintState(itemEl) {
        const hint = document.getElementById('kosmateRadialHint');
        if (!hint) return;
        if (itemEl) {
            const title = itemEl.getAttribute('data-radial-title') || itemEl.innerText.trim();
            hint.textContent = `ปล่อยนิ้วเพื่อเปิด: ${title}`;
            hint.classList.add('active-target');
        } else {
            hint.textContent = 'ลากนิ้วไปที่ปุ่มแล้วปล่อย';
            hint.classList.remove('active-target');
        }
    }

    function openRadialMenu() {
        const overlay = document.getElementById('kosmateRadialMenuOverlay');
        if (!overlay) return;
        overlay.querySelectorAll('.kosmate-radial-item.is-active').forEach(el => el.classList.remove('is-active'));
        setRadialHintState(null);
        overlay.classList.add('open');
        overlay.setAttribute('aria-hidden', 'false');
    }

    function closeRadialMenu() {
        const overlay = document.getElementById('kosmateRadialMenuOverlay');
        if (!overlay) return;
        overlay.classList.remove('open');
        overlay.setAttribute('aria-hidden', 'true');
        overlay.querySelectorAll('.kosmate-radial-item.is-active').forEach(el => el.classList.remove('is-active'));
        setRadialHintState(null);
    }

    function toggleRadialMenu() {
        const overlay = document.getElementById('kosmateRadialMenuOverlay');
        if (!overlay) return;
        if (overlay.classList.contains('open')) closeRadialMenu();
        else openRadialMenu();
    }

    function executeRadialAction(action) {
        if (action === 'tx') {
            if (isReadOnlySession()) { notifyReadOnlyBlocked(); return; }
            openTransactionEntry();
        }
        else if (action === 'daily') triggerDailyReportAction();
        else if (action === 'qc') window.StockMSUI.triggerQCAction();
        else if (action === 'layout') triggerStockLayoutAction();
    }

    function bindRadialFabMenuEvents() {
        const fabBtn = document.getElementById('kosmateMainFabBtn');
        const overlay = document.getElementById('kosmateRadialMenuOverlay');
        const closeBtn = document.getElementById('kosmateRadialCloseBtn');
        if (!fabBtn || !overlay || fabBtn.dataset.radialBound === '1') return;
        fabBtn.dataset.radialBound = '1';
        fabBtn.style.touchAction = 'none';

        let dragState = null;
        let suppressNextFabClickAt = 0;

        const findHoveredItem = (x, y) => {
            const direct = document.elementFromPoint(x, y)?.closest?.('.kosmate-radial-item');
            if (direct && overlay.contains(direct)) return direct;
            let best = null;
            let bestDist = 48;
            overlay.querySelectorAll('.kosmate-radial-item').forEach(item => {
                const circle = item.querySelector('.kosmate-radial-circle') || item;
                const r = circle.getBoundingClientRect();
                if (!r.width) return;
                const dist = Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2));
                if (dist <= bestDist) {
                    bestDist = dist;
                    best = item;
                }
            });
            return best;
        };

        const highlightItemAt = (x, y) => {
            const matched = findHoveredItem(x, y);
            overlay.querySelectorAll('.kosmate-radial-item').forEach(el => {
                el.classList.toggle('is-active', el === matched);
            });
            setRadialHintState(matched);
            return matched;
        };

        fabBtn.addEventListener('pointerdown', (e) => {
            if (e.button && e.button !== 0) return;
            const wasClosed = !overlay.classList.contains('open');
            dragState = { active: true, startX: e.clientX, startY: e.clientY, dragged: false };
            if (wasClosed) {
                openRadialMenu();
                suppressNextFabClickAt = Date.now();
            }
        });

        fabBtn.addEventListener('click', (e) => {
            e.preventDefault();
            if (Date.now() - suppressNextFabClickAt < 380) {
                suppressNextFabClickAt = 0;
                return;
            }
            toggleRadialMenu();
        });

        window.addEventListener('pointermove', (e) => {
            if (!dragState?.active || !overlay.classList.contains('open')) return;
            if (Math.hypot(e.clientX - dragState.startX, e.clientY - dragState.startY) >= 14) {
                dragState.dragged = true;
            }
            highlightItemAt(e.clientX, e.clientY);
        }, { passive: true });

        const finishDrag = (e) => {
            if (!dragState?.active) return;
            const st = dragState;
            dragState = null;
            if (!overlay.classList.contains('open')) return;
            const targetItem = st.dragged ? highlightItemAt(e.clientX, e.clientY) : null;
            if (st.dragged) suppressNextFabClickAt = Date.now();
            if (targetItem) {
                const action = targetItem.getAttribute('data-radial-action');
                closeRadialMenu();
                executeRadialAction(action);
            } else if (st.dragged) {
                overlay.querySelectorAll('.kosmate-radial-item.is-active').forEach(el => el.classList.remove('is-active'));
                setRadialHintState(null);
            }
        };
        window.addEventListener('pointerup', finishDrag);
        window.addEventListener('pointercancel', finishDrag);

        overlay.querySelectorAll('.kosmate-radial-item').forEach(item => {
            item.addEventListener('click', (e) => {
                e.stopPropagation();
                const action = item.getAttribute('data-radial-action');
                closeRadialMenu();
                executeRadialAction(action);
            });
        });

        if (closeBtn) {
            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                closeRadialMenu();
            });
        }

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay || e.target === document.getElementById('kosmateRadialHint')) {
                closeRadialMenu();
            }
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && overlay.classList.contains('open')) {
                closeRadialMenu();
            }
        });
    }

    window.StockMSUI = {
        closeModal,
        bringModalToFront,
        openChangePasswordModal,
        openAdminUserModal,
        openAdminEditUser,
        cancelAdminEditUser,
        openOnlinePresenceAction,
        openQcPendingReminderModal,
        switchPendingQcTab,
        setPendingQcCatFilter,
        openQuickQcEntryModal,
        computePendingQcReminders,
        refreshQcPendingReminders,
        openFilterPaperModal,
        switchFilterPaperTab,
        refreshFilterPaperBadges,
        onFilterPaperMachineChange,
        addFilterPaperReplaceRow,
        removeFilterPaperReplaceRow,
        updateFilterPaperReplacePreview,
        submitFilterPaperReplace,
        deleteFilterPaperCycle,
        editFilterPaperItem,
        resetFilterPaperItemForm,
        submitFilterPaperItem,
        promptAdjustFilterPaperStock,
        deleteFilterPaperItem,
        addFilterPaperMachine,
        removeFilterPaperMachine,
        addFilterPaperRecipeRow,
        removeFilterPaperRecipeRow,
        submitFilterPaperSettings,
        navigateSeamlessly,
        handleSeamlessHostNav,
        openAdminCompareModal,
        openAdminQuotaModal,
        archiveFactoryOldMonths,
        resetAdminQuotaCounters: function () {
            if (!isPrimaryAdminSession()) return;
            resetQuotaCounters();
            openAdminQuotaModal(false);
        },
        loadMoreAdminLogs: () => renderAdminLogsModal(false, true),
        setAdminTopRankMode,
        setAdminInsightCategory,
        openAdminLogsModal,
        renderAdminLogsModal,
        previewLogSnapshot,
        adminRollbackFactory,
        clearAuditLogsByPeriod,
        setMobileTankFilter,
        promptAdminResetPwd,
        switchMobileTab,
        openTransactionEntry,
        triggerDailyReportAction,
        triggerStockLayoutAction,
        openRadialMenu,
        closeRadialMenu,
        toggleRadialMenu,
        executeRadialAction,
        openFullHistoryView: function () {
            if (isDashboardPage()) {
                navigateSeamlessly('index.html');
            } else {
                switchMobileTab('reports');
                const hist = document.getElementById('transactionTableBody')?.closest('.glass-card');
                hist?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
        },
        triggerPrimaryFab: function () {
            const isMobileView = window.innerWidth <= 900 || document.body.classList.contains('kosmate-force-mobile');
            if (isMobileView) {
                toggleRadialMenu();
                return;
            }
            if (isReadOnlySession()) { notifyReadOnlyBlocked(); return; }
            openTransactionEntry();
        },
        triggerQCAction: function () {
            if (isDashboardPage() && typeof window.openQCAnomalyModal === 'function') {
                window.openQCAnomalyModal('trend');
            } else {
                navigateSeamlessly('dashboard.html');
            }
        },
        triggerBackupAction: function () {
            if (typeof window.exportData === 'function') {
                window.exportData();
                return;
            }
            const activeFactory = getActiveFactoryId();
            if (!activeFactory) return;
            const p = readWorkingPayload(activeFactory);
            const cleanPlan = { ...(p.planning_data || {}) };
            delete cleanPlan.filterPaper;
            delete cleanPlan.degreeGroups;
            delete cleanPlan.chunkManifest;
            const dataStr = JSON.stringify({
                factoryId: activeFactory,
                transactions: p.liquor_transactions || [],
                tankConfig: p.tank_config || {},
                activeTanks: p.active_tanks || { high: null, deg40: null, nextHigh: null, next40: null },
                planningData: cleanPlan,
                customTanks: p.custom_tanks || UNIFIED_DEFAULT_TANKS,
                customBuildings: p.custom_buildings || UNIFIED_DEFAULT_BUILDINGS,
                customDegreeGroups: normalizeDegreeGroups(p.custom_degree_groups),
                tankSettingsHistory: p.tank_settings_history || [],
                globalSettings: p.global_settings || {},
                customQCLimits: p.custom_qc_limits || {},
                filterPaperData: normalizeFilterPaperData(p.filter_paper_data)
            }, null, 2);
            const blob = new Blob([dataStr], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `blending_stock_${activeFactory}_${new Date().toISOString().split('T')[0]}.json`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        },
        triggerImportAction: function () {
            if (getSession()?.role !== 'admin') {
                if (typeof Swal !== 'undefined') Swal.fire('จำกัดสิทธิ์เฉพาะ Admin', 'ฟังก์ชันนำเข้าข้อมูล (Import) เปิดใช้งานได้เฉพาะผู้ดูแลระบบ (Admin) เท่านั้น', 'warning');
                return;
            }
            const imp = document.getElementById('importFile');
            if (imp) { imp.click(); return; }
            let globalImp = document.getElementById('stockmsGlobalImportInput');
            if (!globalImp) {
                globalImp = document.createElement('input');
                globalImp.type = 'file';
                globalImp.id = 'stockmsGlobalImportInput';
                globalImp.accept = '.json';
                globalImp.className = 'hidden';
                globalImp.addEventListener('change', (ev) => {
                    const file = ev.target.files?.[0];
                    if (!file) return;
                    const reader = new FileReader();
                    reader.onload = async (rev) => {
                        try {
                            const imported = JSON.parse(rev.target.result);
                            if (window.StockMSBackup && typeof window.StockMSBackup.importUnifiedBackup === 'function') {
                                const res = await window.StockMSBackup.importUnifiedBackup(imported, { fileName: file.name });
                                if (res && !res.cancelled && typeof Swal !== 'undefined') {
                                    await Swal.fire(res.ok ? 'นำเข้าข้อมูลสำเร็จ!' : 'นำเข้าข้อมูลในเครื่องแล้ว (รอซิงค์)', res.ok ? `โหลดข้อมูลและซิงค์เข้าสู่ฐานข้อมูลกลางเรียบร้อย (${res.summaryInfo.txCount.toLocaleString()} รายการ)` : 'บันทึกในเครื่องแล้วแต่ยังส่งขึ้นฐานข้อมูลไม่สำเร็จ', res.ok ? 'success' : 'warning');
                                }
                                globalImp.value = '';
                                return;
                            }
                            if (!imported || typeof imported !== 'object' || Array.isArray(imported)) {
                                throw new Error('โครงสร้างไฟล์ JSON ไม่ถูกต้อง');
                            }
                            const validKeys = ['transactions', 'liquor_transactions', 'customTanks', 'custom_tanks', 'customBuildings', 'custom_buildings', 'filterPaperData', 'filter_paper_data'];
                            if (!validKeys.some(k => k in imported)) {
                                throw new Error('ไม่พบข้อมูลระบบ StockMS ในไฟล์ JSON');
                            }
                            const activeFactory = getActiveFactoryId();
                            if (!activeFactory) return;
                            const reg = getLocalUsersRegistry();
                            const rawBldgs = imported.customBuildings || imported.custom_buildings || UNIFIED_DEFAULT_BUILDINGS;
                            const firstBldgKey = Object.keys(rawBldgs)[0] || 'Building_High';
                            const legacyMap = { B_70_Large: 'Building_High', B_70: 'Building_110', B_40: 'Building_111' };
                            const rawTanks = imported.customTanks || imported.custom_tanks || UNIFIED_DEFAULT_TANKS;
                            const mappedTanks = rawTanks.map(t => {
                                const c = { ...t };
                                const tid = String(c.id || '');
                                if (legacyMap[c.b] && rawBldgs[legacyMap[c.b]]) c.b = legacyMap[c.b];
                                else if (!rawBldgs[c.b]) {
                                    if (tid.includes('111') && rawBldgs.Building_111) c.b = 'Building_111';
                                    else if (tid.includes('110') && rawBldgs.Building_110) c.b = 'Building_110';
                                    else c.b = rawBldgs.Building_High ? 'Building_High' : firstBldgKey;
                                }
                                return c;
                            });
                            const rawPlan = { ...(imported.planningData || imported.planning_data || {}) };
                            const exFp = imported.filterPaperData || imported.filter_paper_data || rawPlan.filterPaper;
                            const exDeg = imported.customDegreeGroups || imported.custom_degree_groups || rawPlan.degreeGroups;
                            delete rawPlan.filterPaper;
                            delete rawPlan.degreeGroups;
                            const payload = {
                                username: activeFactory,
                                factoryName: reg[activeFactory]?.displayName || activeFactory,
                                initialized: true,
                                updatedAt: new Date().toISOString(),
                                liquor_transactions: Array.isArray(imported.transactions) ? imported.transactions : (Array.isArray(imported.liquor_transactions) ? imported.liquor_transactions : []),
                                tank_config: imported.tankConfig || imported.tank_config || {},
                                active_tanks: { high: null, deg40: null, nextHigh: null, next40: null, ...(imported.activeTanks || imported.active_tanks || {}) },
                                planning_data: { highSupply: 0, highUsage: 0, deg40Usage: 0, deg35Usage: 0, deg30Usage: 0, deg28Usage: 0, ...rawPlan },
                                custom_tanks: mappedTanks,
                                custom_buildings: rawBldgs,
                                custom_degree_groups: normalizeDegreeGroups(exDeg),
                                global_settings: imported.globalSettings || imported.global_settings || { cap40: 1568000, cap35: 1568000, cap30: 1568000, cap28: 1568000, cap70: 0 },
                                tank_settings_history: imported.tankSettingsHistory || imported.tank_settings_history || [],
                                custom_qc_limits: imported.customQCLimits || imported.custom_qc_limits || {},
                                filter_paper_data: normalizeFilterPaperData(exFp)
                            };
                            if (typeof Swal !== 'undefined') {
                                Swal.fire({
                                    title: 'กำลังนำเข้าและซิงค์ขึ้นคลาวด์...',
                                    text: `กำลังอัปโหลด ${payload.liquor_transactions.length.toLocaleString()} รายการ กรุณารอสักครู่`,
                                    allowOutsideClick: false,
                                    didOpen: () => Swal.showLoading()
                                });
                            }
                            writeTenantLocalPayload(activeFactory, payload);
                            applyPayloadToWorkingLocalStorage(payload, activeFactory);
                            const synced = await saveFactoryToCloudNow(activeFactory, payload);
                            if (typeof Swal !== 'undefined') {
                                const errInfo = (!synced && lastCloudSaveError) ? ` [${lastCloudSaveError.code}/${lastCloudSaveError.stage}: ${sanitizeCloudErrorMessage(lastCloudSaveError.message)}]` : '';
                                await Swal.fire(synced ? 'นำเข้าข้อมูลสำเร็จ!' : 'นำเข้าข้อมูลในเครื่องแล้ว (รอซิงค์)', synced ? `โหลดข้อมูลและซิงค์เข้าสู่ฐานข้อมูลกลางเรียบร้อย (${payload.liquor_transactions.length.toLocaleString()} รายการ)` : `บันทึกในเครื่องแล้วแต่ส่งขึ้นคลาวด์ไม่สำเร็จ${errInfo}`, synced ? 'success' : 'warning');
                            }
                            triggerHostPageReload();
                            refreshMobileShellData();
                        } catch (err) {
                            if (typeof Swal !== 'undefined') Swal.fire('พบข้อผิดพลาด', sanitizeCloudErrorMessage(err) || 'ไฟล์ JSON ไม่ถูกต้อง', 'error');
                        }
                        globalImp.value = '';
                    };
                    reader.readAsText(file);
                });
                document.body.appendChild(globalImp);
            }
            globalImp.click();
        }
    };

    async function waitForFirebaseAuthRestore(timeoutMs = 1200) {
        if (!fbAuth || fbAuth.currentUser) return fbAuth?.currentUser || null;
        return new Promise((resolve) => {
            let done = false;
            let unsub = null;
            const finish = (u) => {
                if (done) return;
                done = true;
                try { if (typeof unsub === 'function') unsub(); } catch (e) { }
                resolve(u || null);
            };
            try {
                unsub = fbAuth.onAuthStateChanged((user) => finish(user));
            } catch (e) {
                finish(null);
            }
            setTimeout(() => finish(fbAuth?.currentUser || null), timeoutMs);
        });
    }

    // =========================================================================
    // 12. BOOTSTRAP ON DOCUMENT READY
    // =========================================================================
    async function bootstrapStockMS() {
        document.documentElement.classList.remove('dark');
        try {
            localStorage.removeItem('app_theme');
            localStorage.removeItem('app_sound_muted');
        } catch (e) { }

        const onFrontend = isFrontendPage();
        if (!onFrontend) document.body.classList.add('stockms-locked');
        initFirebaseInstances();
        injectGlobalUI();
        installDynamicModalStackObserver();
        if (!onFrontend) {
            restorePersistentFullscreen();
            installSeamlessLinkInterceptor();
        }
        patchHostStorageHooks();

        // Default mobile tab class cleanly
        if (!onFrontend && window.innerWidth <= 900) {
            document.body.classList.add('kosmate-tab-active');
        }

        const session = getSession();
        if (!session) {
            clearWorkingLocalStorage();
            if (onFrontend) {
                if (typeof window.onStockMSAuthReady === 'function') window.onStockMSAuthReady(null);
            } else {
                showLoginOverlay();
            }
            updateCloudBadgeUI();
            return;
        }

        // Validate saved session against latest local user registry (catches password change while tab was closed)
        const regCheck = getLocalUsersRegistry();
        const storedRec = regCheck[session.username];
        if (!storedRec || storedRec.active === false) {
            await forceLogoutDueToPasswordChange(session.username, { changedBy: 'ผู้ดูแลระบบ' });
            updateCloudBadgeUI();
            return;
        }
        const curFp = getPasswordFingerprint(storedRec.passwordHash);
        const curVer = Number(storedRec.authVersion) || 1;
        if ((session.passwordHashFingerprint && curFp && curFp !== session.passwordHashFingerprint)
            || (session.authVersion && curVer > Number(session.authVersion))) {
            await forceLogoutDueToPasswordChange(session.username, { changedBy: 'ผู้ดูแลระบบหรือผู้ใช้งานอื่น' });
            updateCloudBadgeUI();
            return;
        }
        if (!session.passwordHashFingerprint || !session.authVersion) {
            session.passwordHashFingerprint = curFp;
            session.authVersion = curVer;
            session.passwordChangedAt = storedRec.passwordChangedByUserAt || storedRec.updatedAt || '';
            saveSession(session, !!localStorage.getItem(SESSION_STORAGE_KEY));
        }

        // Wait briefly for Firebase Auth persistence restore on page reload; sign out legacy anonymous tokens
        const restoredUser = await waitForFirebaseAuthRestore(3500);
        if (restoredUser && restoredUser.isAnonymous && fbAuth) {
            try { await fbAuth.signOut(); } catch (e) { }
            document.body.classList.remove('stockms-readonly-mode');
        clearSession();
            clearWorkingLocalStorage();
            if (onFrontend) {
                if (typeof window.onStockMSAuthReady === 'function') window.onStockMSAuthReady(null);
            } else {
                showLoginOverlay();
            }
            updateCloudBadgeUI();
            return;
        }

        // Resume active session cleanly
        document.body.classList.remove('stockms-locked');
        document.getElementById('authLoginOverlay')?.classList.add('hidden');
        await activateWorkspace(getActiveFactoryId());
        if (typeof window.handleQCUrlRouting === 'function') {
            try { window.handleQCUrlRouting(); } catch (e) { }
        }
        if (onFrontend && typeof window.onStockMSAuthReady === 'function') {
            window.onStockMSAuthReady(session);
        }

        // Periodically refresh 24h QC pending badge every 60s
        if (!window.__stockmsQcReminderInterval) {
            window.__stockmsQcReminderInterval = setInterval(() => {
                if (getSession()) refreshQcPendingReminders();
            }, 60000);
        }

        if (!onFrontend && !isDashboardPage()) {
            const h = window.location.hash;
            if (h === '#new-tx' && !isReadOnlySession()) setTimeout(() => window.StockMSUI.openTransactionEntry(), 250);
            else if (h === '#daily-report') setTimeout(() => window.StockMSUI.triggerDailyReportAction(), 250);
            else if (h === '#stock-layout') setTimeout(() => window.StockMSUI.triggerStockLayoutAction(), 250);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootstrapStockMS);
    } else {
        setTimeout(bootstrapStockMS, 0);
    }
})();
