/*!
 * StockMS Bidirectional Bridge — Connects Frontend.html (Daily Operations)
 * <-> index.html (Stock Control Ledger) <-> dashboard.html (Executive Analytics)
 * Single source of truth: shared multi-tenant payload in firebase-sync.js.
 */
(function (global) {
    'use strict';

    const DEFAULT_BUILDINGS_META = [
        { id: 'b110', name: 'อาคาร 110', chartTitle: 'Stock น้ำสุรา 70 อ.110', bannerBg: '#1B3B2B', accentHex: '#1F8A65', yMax: 200000, yStep: 50000, shortName: 'อาคาร 110 (70°)', degree: 70, spiritType: 'สุราขาว 70 ดีกรี', desc: 'จัดเก็บน้ำสุราดีกรีสูง 70° เตรียมปรุง', accent: 'forest' },
        { id: 'b111', name: 'อาคาร 111', chartTitle: 'Stock น้ำสุรา 40 อ.111', bannerBg: '#1B3B2B', accentHex: '#FF3EA5', yMax: 150000, yStep: 50000, shortName: 'อาคาร 111 (40°)', degree: 40, spiritType: 'สุราขาว 40 ดีกรี', desc: 'จัดเก็บน้ำสุราหลังปรุง 40° (เกณฑ์ค้างถัง ≥ 20,000.00 ลิตร)', accent: 'hotpink' },
        { id: 'aging', name: 'อาคารโรงบ่ม', chartTitle: 'Stock น้ำสุรา 70 อาคารโรงบ่ม', bannerBg: '#1B3B2B', accentHex: '#1F8A65', yMax: 700000, yStep: 200000, shortName: 'โรงบ่ม (70°)', degree: 70, spiritType: 'สุราขาว 70 ดีกรี', desc: 'จัดเก็บน้ำสุรา 70° จากการกลั่นและบ่ม', accent: 'forest' },
        { id: 'b113', name: 'อาคารบรรจุ / ถังรอบรรจุ', chartTitle: 'Stock น้ำสุรา 40 ถังรอบรรจุ', bannerBg: '#1B3B2B', accentHex: '#FF3EA5', yMax: 20000, yStep: 5000, shortName: 'ถังรอบรรจุ', degree: 40, spiritType: 'สุราขาว 40 ดีกรี', desc: 'ถังเตรียมรอบรรจุจ่ายเข้าสายการบรรจุ', accent: 'hotpink' }
    ];

    function round4(n) {
        return Math.round((Number(n) || 0) * 10000) / 10000;
    }

    function ceToBe(dateStr) {
        const s = String(dateStr || '').trim().slice(0, 10);
        const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
        const useS = m ? s : new Date().toISOString().slice(0, 10);
        const pm = useS.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
        if (!pm) return '2569-11-17';
        let y = parseInt(pm[1], 10);
        if (y < 2400) y += 543;
        return `${y}-${String(parseInt(pm[2], 10)).padStart(2, '0')}-${String(parseInt(pm[3], 10)).padStart(2, '0')}`;
    }

    function beToCe(dateStr) {
        const s = String(dateStr || '').trim().slice(0, 10);
        const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
        if (!m) return new Date().toISOString().slice(0, 10);
        let y = parseInt(m[1], 10);
        if (y >= 2400) y -= 543;
        return `${y}-${String(parseInt(m[2], 10)).padStart(2, '0')}-${String(parseInt(m[3], 10)).padStart(2, '0')}`;
    }

    function isBlendingVesselId(id) {
        const s = String(id || '').trim();
        return s.startsWith('ถังปรุงสุรา') || s.startsWith('ถังปรุง') || s.includes('ปรุงสุรา');
    }

    function isBottlingTankId(id) {
        if (typeof global.isBottlingBufferTank === 'function' && global.isBottlingBufferTank(id)) return true;
        const s = String(id || '').trim();
        return s.startsWith('เตรียม ') || s.includes('/113') || s.startsWith('รอบรรจุ') || s.includes('รอบรรจุ')
            || ['2301', '2302', '2303', '2304', '2319'].some(code => s === code || s.startsWith(code));
    }

    function makeIndexBatchCode(ceDate, modeChar, seqOrTank) {
        const parts = String(beToCe(ceDate)).split('-');
        const yy = (parts[0] || '2026').slice(-2);
        const mm = (parts[1] || '01').padStart(2, '0');
        const dd = (parts[2] || '01').padStart(2, '0');
        let suffix = String(seqOrTank || '01').replace(/[^0-9]/g, '');
        if (!suffix) suffix = '01';
        if (suffix.length > 2) suffix = suffix.slice(-2);
        suffix = suffix.padStart(2, '0');
        return `${dd}${mm}${yy}${modeChar}${suffix}`;
    }

    function degreeToSpiritType(deg) {
        const d = Number(deg);
        if (d === 40) return 'สุราขาว 40 ดีกรี';
        if (d === 75) return 'สุราขาวดีกรีสูง 75-A';
        if (d === 95) return 'แอลกอฮอล์ 95 ดีกรี';
        if (d > 0 && d < 65) return `สุราขาว ${d} ดีกรี`;
        return 'สุราขาว 70 ดีกรี';
    }

    function resolveTankDegree(tankDef, customBuildings) {
        if (!tankDef) return 70;
        const tType = String(tankDef.type || customBuildings?.[tankDef.b]?.type || '').trim();
        if (tType === 'High' || tType === '70' || tType === '70Deg') return 70;
        const num = parseFloat(tType.replace(/[^0-9.]/g, ''));
        if (Number.isFinite(num) && num > 0) return num;
        if (tankDef.b === 'Building_111' || isBottlingTankId(tankDef.id)) return 40;
        return 70;
    }

    function resolveFrontendBuildingId(tankDef, customBuildings, degreeGroups) {
        const tid = String(tankDef?.id || '').trim();
        if (isBottlingTankId(tid)) return 'b113';
        const bKey = String(tankDef?.b || '').trim();
        if (bKey === 'Building_110') return 'b110';
        if (bKey === 'Building_111') return 'b111';
        if (bKey === 'Building_High') return 'aging';
        if (bKey && customBuildings && customBuildings[bKey]) return bKey;
        if (global.StockMSDegreeGroups?.resolveTankGroup) {
            const grp = global.StockMSDegreeGroups.resolveTankGroup(tankDef, customBuildings, degreeGroups);
            return grp?.category === 'raw' ? 'aging' : 'b111';
        }
        const bType = String(tankDef?.type || customBuildings?.[bKey]?.type || '').trim();
        if (bType === 'High' || bType === '70' || bType === '70Deg') return 'aging';
        return 'b111';
    }

    function computeAutoYScale(maxCap, fallbackMax, fallbackStep) {
        const cap = Number(maxCap) || 0;
        if (cap <= 0) return { yMax: fallbackMax, yStep: fallbackStep };
        const padded = cap * 1.15;
        if (padded <= 25000) return { yMax: Math.ceil(padded / 5000) * 5000, yStep: 5000 };
        if (padded <= 120000) return { yMax: Math.ceil(padded / 25000) * 25000, yStep: 25000 };
        if (padded <= 300000) return { yMax: Math.ceil(padded / 50000) * 50000, yStep: 50000 };
        return { yMax: Math.ceil(padded / 100000) * 100000, yStep: Math.ceil((Math.ceil(padded / 100000) * 100000) / 4 / 50000) * 50000 };
    }

    function computeDayTxSignature(dayTxs) {
        if (!Array.isArray(dayTxs) || dayTxs.length === 0) return 'empty';
        const norm = dayTxs
            .map(tx => {
                const qc = tx.qcData && typeof tx.qcData === 'object'
                    ? ['degree', 'ph', 'acid', 'aldehyde', 'fusel', 'turbidity'].map(k => String(tx.qcData[k] ?? '')).join(',')
                    : '';
                const feMetaStr = tx.feMeta && typeof tx.feMeta === 'object'
                    ? Object.keys(tx.feMeta).sort().map(k => `${k}:${JSON.stringify(tx.feMeta[k] ?? '')}`).join(',')
                    : '';
                const slSig = Array.isArray(tx.sourceLayers)
                    ? tx.sourceLayers.map(l => `${l.date || ''}:${round4(l.volume ?? l.vol ?? 0)}:${l.sourceBatch || l.batch || ''}`).join('~')
                    : '';
                const grp = tx.relatedGroup ?? tx.relatedId ?? '';
                return [
                    String(tx.type || '').toUpperCase(),
                    String(tx.tankId || ''),
                    String(round4(tx.volume)),
                    String(tx.targetDegree || ''),
                    String(tx.batch || ''),
                    String(tx.fromTank || ''),
                    String(tx.toTank || tx.destinationTank || ''),
                    String(tx.feKind || ''),
                    String(tx.notes || ''),
                    String(grp),
                    feMetaStr,
                    slSig,
                    qc
                ].join('|');
            })
            .sort()
            .join(';;');
        // Fast FNV-1a 32-bit hash + length
        let h = 2166136261;
        for (let i = 0; i < norm.length; i++) {
            h ^= norm.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return `${dayTxs.length}:${(h >>> 0).toString(16)}`;
    }

    function buildFactoryProfile(payload, baseMasterTanks) {
        const safePayload = payload || {};
        const txs = Array.isArray(safePayload.liquor_transactions) ? safePayload.liquor_transactions : [];
        const customBuildings = (safePayload.custom_buildings && typeof safePayload.custom_buildings === 'object')
            ? safePayload.custom_buildings
            : {
                Building_High: { name: 'โรงบ่ม (70 ดีกรี)', type: 'High' },
                Building_110: { name: 'อาคาร 110 (70 ดีกรี, 40 ดีกรี)', type: 'High' },
                Building_111: { name: 'อาคาร 111 (40 ดีกรี)', type: '40Deg' }
            };
        const rawTanks = (Array.isArray(safePayload.custom_tanks) && safePayload.custom_tanks.length)
            ? safePayload.custom_tanks
            : [];
        const allTanksList = (typeof global.ensureReferencedTanksInList === 'function')
            ? global.ensureReferencedTanksInList(rawTanks, txs)
            : rawTanks.map(t => ({ ...t }));
        const tankConfig = (safePayload.tank_config && typeof safePayload.tank_config === 'object') ? safePayload.tank_config : {};
        const feMeta = safePayload.planning_data?.frontendMeta || {};
        const feTankConfigs = (feMeta.tankConfigs && typeof feMeta.tankConfigs === 'object') ? feMeta.tankConfigs : {};
        const rawDegreeGroups = Array.isArray(safePayload.custom_degree_groups) && safePayload.custom_degree_groups.length
            ? safePayload.custom_degree_groups
            : (global.StockMSDegreeGroups?.getDefaults?.() || [
                { id: 'High', degreeKey: '70', name: 'สุราขาวดีกรีสูง 70° (โรงบ่ม)', shortName: 'โรงบ่ม 70°', category: 'raw', color: '#10b981', agingDays: 14, isSystem: true },
                { id: '40Deg', degreeKey: '40', name: 'น้ำสุรา 40° (บรรจุ/ปรุง)', shortName: 'น้ำสุรา 40°', category: 'finished', color: '#f59e0b', agingDays: 7, isSystem: true },
                { id: '35Deg', degreeKey: '35', name: 'น้ำสุรา 35°', shortName: 'น้ำสุรา 35°', category: 'finished', color: '#3b82f6', agingDays: 7, isSystem: false },
                { id: '30Deg', degreeKey: '30', name: 'น้ำสุรา 30°', shortName: 'น้ำสุรา 30°', category: 'finished', color: '#8b5cf6', agingDays: 7, isSystem: false },
                { id: '28Deg', degreeKey: '28', name: 'น้ำสุรา 28°', shortName: 'น้ำสุรา 28°', category: 'finished', color: '#ec4899', agingDays: 7, isSystem: false }
            ]);
        const degreeGroups = global.StockMSDegreeGroups?.normalize
            ? global.StockMSDegreeGroups.normalize(rawDegreeGroups)
            : rawDegreeGroups;
        const resolveGroup = (typeOrDef) => {
            if (typeof typeOrDef === 'object' && typeOrDef !== null) {
                if (global.StockMSDegreeGroups?.resolveTankGroup) {
                    return global.StockMSDegreeGroups.resolveTankGroup(typeOrDef, customBuildings, degreeGroups);
                }
                const deg = resolveTankDegree(typeOrDef, customBuildings);
                return degreeGroups.find(g => String(g.degreeKey) === String(deg)) || degreeGroups[0];
            }
            if (global.StockMSDegreeGroups?.getByIdOrDegree) {
                return global.StockMSDegreeGroups.getByIdOrDegree(typeOrDef, degreeGroups);
            }
            return degreeGroups.find(g => g.id === typeOrDef || g.degreeKey === String(typeOrDef)) || degreeGroups[0];
        };

        const baseLookup = {};
        (Array.isArray(baseMasterTanks) ? baseMasterTanks : []).forEach(bt => {
            baseLookup[bt.id] = bt;
        });

        const txCountByTank = {};
        txs.forEach(tx => {
            const tid = String(tx?.tankId || '').trim();
            if (tid) txCountByTank[tid] = (txCountByTank[tid] || 0) + 1;
        });

        const seen = new Set();
        const masterTanks = [];
        allTanksList.forEach((t, idx) => {
            const tid = String(t?.id || '').trim();
            if (!tid || seen.has(tid)) return;
            // Always exclude blending mixer vessels (ถังปรุงสุรา 1/2) from storage capacity & tank inventory
            if (isBlendingVesselId(tid)) return;
            seen.add(tid);

            const bId = resolveFrontendBuildingId(t, customBuildings, degreeGroups);
            const grp = resolveGroup(t);
            const degKey = String(grp?.degreeKey || resolveTankDegree(t, customBuildings) || '70').trim();
            const degNum = parseFloat(degKey);
            const effDeg = Number.isFinite(degNum) && degNum > 0 ? degNum : (grp?.category === 'raw' ? 70 : 40);
            const category = (bId === 'b113') ? 'finished' : (grp?.category === 'raw' ? 'raw' : 'finished');
            const baseMatch = baseLookup[tid] || null;
            const cfgOverride = feTankConfigs[tid] || {};
            const tc = tankConfig[tid] || {};
            // Master Setup custom_tanks.cap ALWAYS takes precedence so edits in index.html propagate immediately
            const cap = Number(t.cap) > 0
                ? Number(t.cap)
                : (Number(cfgOverride.workingVol) > 0
                    ? Number(cfgOverride.workingVol)
                    : (baseMatch?.workingVol || (bId === 'b113' ? 16000 : (bId === 'b111' ? 112000 : 161000))));
            const spiritType = (grp?.id === 'High' && degKey === '70')
                ? (grp.name || 'สุราขาว 70 ดีกรี')
                : (grp?.id === '40Deg' && degKey === '40')
                    ? (grp.name || 'สุราขาว 40 ดีกรี')
                    : (grp?.name || degreeToSpiritType(effDeg));
            const sapLoc = baseMatch?.sapLoc || (/^\d{4}$/.test(tid) ? tid : '-');
            const chartNo = baseMatch?.chartNo || tid;

            const gs = (safePayload.global_settings && typeof safePayload.global_settings === 'object') ? safePayload.global_settings : {};
            const includeInCap = global.StockMSDegreeGroups?.isTankIncludedInCapacity
                ? global.StockMSDegreeGroups.isTankIncludedInCapacity(t, tankConfig, gs)
                : (tc.status !== 'bonded' && tc.status !== 'repair' && tc.includeInCap !== false);
            const tankEntry = {
                id: tid,
                chartNo,
                building: bId,
                indexBuilding: t.b || (bId === 'aging' ? 'Building_High' : (bId === 'b110' ? 'Building_110' : (bId === 'b111' ? 'Building_111' : bId))),
                sapLoc,
                rowExcel: baseMatch?.rowExcel || (100 + idx),
                degree: effDeg,
                degreeKey: degKey,
                groupId: grp?.id || (category === 'raw' ? 'High' : `${degKey}Deg`),
                category,
                color: grp?.color || (category === 'raw' ? '#1F8A65' : '#FF3EA5'),
                spiritType,
                workingVol: cap,
                nov1: 0,
                nov17: 0,
                status: tc.status || 'normal',
                statusNote: tc.note || '',
                includeInCap,
                explicitIncludeInCap: typeof tc.includeInCap === 'boolean' ? tc.includeInCap : null,
                priorLotInfo: cfgOverride.priorLotInfo !== undefined ? cfgOverride.priorLotInfo : (baseMatch?.priorLotInfo || '')
            };
            if (bId === 'b113') tankEntry.label = `ถังรอบรรจุ (${tid})`;
            masterTanks.push(tankEntry);
        });

        // Sort tanks nicely within each building
        const naturalSort = (a, b) => a.id.localeCompare(b.id, 'th', { numeric: true });
        masterTanks.sort((a, b) => {
            const ord = { aging: 1, b110: 2, b111: 3, b113: 99 };
            const oa = ord[a.building] || 50;
            const ob = ord[b.building] || 50;
            if (oa !== ob) return oa - ob;
            if (a.building !== b.building) return a.building.localeCompare(b.building, 'th');
            return naturalSort(a, b);
        });

        // Resolve bottling buffer tanks (prep1 / prep2) dynamically per factory
        let b113Tanks = masterTanks.filter(t => t.building === 'b113');
        if (b113Tanks.length === 0) {
            const grp40 = resolveGroup('40Deg');
            const fallback1 = {
                id: 'รอบรรจุ 1', chartNo: 'รอบรรจุ 1', label: 'ถังรอบรรจุ 1',
                building: 'b113', indexBuilding: 'Building_111', sapLoc: '2303', rowExcel: 89,
                degree: 40, degreeKey: '40', groupId: '40Deg', category: 'finished', color: grp40?.color || '#FF3EA5',
                spiritType: grp40?.name || 'สุราขาว 40 ดีกรี', workingVol: 16000, nov1: 0, nov17: 0, status: 'normal'
            };
            const fallback2 = {
                id: 'รอบรรจุ 2', chartNo: 'รอบรรจุ 2', label: 'ถังรอบรรจุ 2',
                building: 'b113', indexBuilding: 'Building_111', sapLoc: '2304', rowExcel: 90,
                degree: 40, degreeKey: '40', groupId: '40Deg', category: 'finished', color: grp40?.color || '#FF3EA5',
                spiritType: grp40?.name || 'สุราขาว 40 ดีกรี', workingVol: 16000, nov1: 0, nov17: 0, status: 'normal'
            };
            masterTanks.push(fallback1, fallback2);
            b113Tanks = [fallback1, fallback2];
        }

        // Prioritize non-repair bottling tanks sorted by actual transaction count descending
        const b113Ranked = [...b113Tanks].sort((a, b) => {
            const aRep = a.status === 'repair' ? 1 : 0;
            const bRep = b.status === 'repair' ? 1 : 0;
            if (aRep !== bRep) return aRep - bRep;
            const diffTx = (txCountByTank[b.id] || 0) - (txCountByTank[a.id] || 0);
            if (diffTx !== 0) return diffTx;
            return naturalSort(a, b);
        });

        const prep1Tank = b113Ranked[0];
        const prep2Tank = b113Ranked.length > 1
            ? (b113Ranked.find(t => t.id !== prep1Tank.id && t.status !== 'repair' && ((txCountByTank[t.id] || 0) > 0 || b113Ranked.length === 2)) || b113Ranked[1])
            : null;
        const hasPrep2 = Boolean(prep2Tank && prep2Tank.id !== prep1Tank.id);

        // Build dynamic buildings list reflecting ALL custom_buildings in Master Setup
        const standardMap = {
            Building_110: { feId: 'b110', meta: DEFAULT_BUILDINGS_META.find(m => m.id === 'b110') },
            Building_111: { feId: 'b111', meta: DEFAULT_BUILDINGS_META.find(m => m.id === 'b111') },
            Building_High: { feId: 'aging', meta: DEFAULT_BUILDINGS_META.find(m => m.id === 'aging') }
        };
        const buildings = [];
        const addedFeBuildingIds = new Set();

        const buildMetaEntry = (feId, indexKey, rawBldgDef, fallbackMeta) => {
            const bTanks = masterTanks.filter(t => t.building === feId);
            const count = bTanks.length;
            const maxCap = bTanks.reduce((m, t) => Math.max(m, Number(t.workingVol) || 0), 0);
            const grp = resolveGroup(rawBldgDef?.type || fallbackMeta?.degree || 'High');
            const isRaw = grp?.category === 'raw';
            const degNum = parseFloat(grp?.degreeKey);
            const effDeg = Number.isFinite(degNum) && degNum > 0 ? degNum : (isRaw ? 70 : 40);
            const name = rawBldgDef?.name || fallbackMeta?.name || indexKey || feId;
            const scale = computeAutoYScale(maxCap, fallbackMeta?.yMax || 200000, fallbackMeta?.yStep || 50000);
            return {
                id: feId,
                indexBuildingKey: indexKey || feId,
                name,
                chartTitle: fallbackMeta?.chartTitle ? `${name} (${grp?.shortName || effDeg + '°'})` : `Stock ${name}`,
                bannerBg: '#1B3B2B',
                accentHex: grp?.color || (isRaw ? '#1F8A65' : '#FF3EA5'),
                yMax: scale.yMax,
                yStep: scale.yStep,
                shortName: `${name}`,
                degree: effDeg,
                degreeKey: String(grp?.degreeKey || effDeg),
                category: isRaw ? 'raw' : 'finished',
                spiritType: grp?.name || fallbackMeta?.spiritType || degreeToSpiritType(effDeg),
                desc: `${grp?.name || (isRaw ? 'วัตถุดิบ/บ่ม' : 'สุราปรุง/บรรจุ')} (${count} ถัง)`,
                accent: isRaw ? 'forest' : 'hotpink',
                isCustom: !fallbackMeta
            };
        };

        // Preserve canonical order for existing standard buildings, then append any custom buildings from Master Setup
        ['Building_110', 'Building_111', 'Building_High'].forEach(idxKey => {
            if (customBuildings[idxKey] || masterTanks.some(t => t.building === standardMap[idxKey].feId)) {
                const feId = standardMap[idxKey].feId;
                buildings.push(buildMetaEntry(feId, idxKey, customBuildings[idxKey], standardMap[idxKey].meta));
                addedFeBuildingIds.add(feId);
            }
        });
        Object.keys(customBuildings).forEach(idxKey => {
            if (standardMap[idxKey]) return;
            if (addedFeBuildingIds.has(idxKey)) return;
            buildings.push(buildMetaEntry(idxKey, idxKey, customBuildings[idxKey], null));
            addedFeBuildingIds.add(idxKey);
        });
        // Always include Bottling Buffer building (b113)
        const b113Fallback = DEFAULT_BUILDINGS_META.find(m => m.id === 'b113');
        const b113Max = b113Tanks.reduce((m, t) => Math.max(m, Number(t.workingVol) || 0), 0);
        const b113Scale = computeAutoYScale(b113Max, 20000, 5000);
        const b113Desc = b113Tanks.length === 1
            ? `ถังรอบรรจุ (${b113Tanks[0].id}) · Working Volume ${(Number(b113Tanks[0].workingVol) || 16000).toLocaleString()} ลิตร (1 ถัง)`
            : `${b113Fallback.desc} (${b113Tanks.length} ถัง)`;
        buildings.push({
            ...b113Fallback,
            yMax: b113Scale.yMax,
            yStep: b113Scale.yStep,
            degreeKey: '40',
            category: 'finished',
            desc: b113Desc
        });

        const tankById = {};
        masterTanks.forEach(t => { tankById[t.id] = t; });

        return {
            factoryId: safePayload.username || '',
            factoryName: safePayload.factoryName || safePayload.username || '',
            masterTanks,
            tankById,
            buildings,
            customBuildingsRaw: customBuildings,
            prep1TankId: prep1Tank.id,
            prep2TankId: hasPrep2 ? prep2Tank.id : null,
            hasPrep2,
            defaultAgingTankId: (masterTanks.find(t => t.building === 'aging' && t.status === 'normal')
                || masterTanks.find(t => t.category === 'raw' && t.status === 'normal')
                || masterTanks[0])?.id || '640/6',
            defaultB110TankId: (masterTanks.find(t => t.building === 'b110' && t.status === 'normal')
                || masterTanks.find(t => t.category === 'raw' && t.status === 'normal')
                || masterTanks[0])?.id || '1/110',
            defaultB111TankId: (masterTanks.find(t => t.building === 'b111' && t.status === 'normal')
                || masterTanks.find(t => t.category !== 'raw' && t.building !== 'b113' && t.status === 'normal')
                || masterTanks[0])?.id || '1/111',
            degreeGroups,
            globalSettings: (safePayload.global_settings && typeof safePayload.global_settings === 'object') ? safePayload.global_settings : {},
            tankConfig,
            useCapacityChecklist: global.StockMSDegreeGroups?.hasExplicitCapacityChecklist
                ? global.StockMSDegreeGroups.hasExplicitCapacityChecklist(allTanksList, tankConfig, safePayload.global_settings || {})
                : false
        };
    }

    function extractSapFromNote(notes) {
        const s = String(notes || '');
        const m = s.match(/SAP[:\s#]*([A-Za-z0-9\-/]+)/i);
        return m ? m[1] : '';
    }

    function extractLineCodeFromNote(notes) {
        const s = String(notes || '');
        const m = s.match(/(?:สาย|Line)[:\s#]*([A-Za-z0-9\-]+)/i);
        return m ? m[1] : '';
    }

    function projectSingleDayFromTxs(beDate, dayTxs, profile, prevFeDay) {
        const parts = String(beDate).split('-');
        const dayNum = parseInt(parts[2], 10) || 1;
        const p1Id = profile.prep1TankId;
        const p2Id = profile.prep2TankId;
        const isPrepTank = (tid) => tid && (tid === p1Id || (p2Id && tid === p2Id));
        const getB = (tid) => profile.tankById[tid]?.building || (isBottlingTankId(tid) ? 'b113' : 'aging');
        const is70Tank = (tid) => {
            const tm = profile.tankById[tid];
            if (tm) return tm.category === 'raw';
            const b = getB(tid);
            return b === 'aging' || b === 'b110';
        };
        const is40AgingTank = (tid) => {
            if (isPrepTank(tid)) return false;
            const tm = profile.tankById[tid];
            if (tm) return tm.category !== 'raw' && tm.building !== 'b113';
            return getB(tid) === 'b111';
        };

        const consumedIds = new Set();

        // 1) Group by relatedGroup / legacy relatedId for paired operations
        const byGroup = new Map();
        const ungrouped = [];
        const isClearedEmptyDay = dayTxs.length === 0 && Boolean(prevFeDay && prevFeDay._txSig && prevFeDay._txSig !== 'empty');
        const safePrevFe = isClearedEmptyDay ? null : prevFeDay;
        dayTxs.forEach(tx => {
            const gVal = (tx.relatedGroup !== undefined && tx.relatedGroup !== null && tx.relatedGroup !== '')
                ? tx.relatedGroup
                : ((tx.relatedId !== undefined && tx.relatedId !== null && tx.relatedId !== '') ? tx.relatedId : null);
            if (gVal !== null) {
                const gk = String(gVal);
                if (!byGroup.has(gk)) byGroup.set(gk, []);
                byGroup.get(gk).push(tx);
            } else {
                ungrouped.push(tx);
            }
        });

        // A) Distillation IN (type === 'IN' into aging or b110)
        const distInTxs = dayTxs.filter(tx => String(tx.type || '').toUpperCase() === 'IN' && is70Tank(tx.tankId) && !isBlendingVesselId(tx.tankId));
        const distByTank = {};
        const distBooking521ByTank = {};
        const distOrder = [];
        const distBatches = [];
        let d1 = 0, d2 = 0, d3 = 0, d4 = 0;
        distInTxs.forEach((tx, idx) => {
            const v = round4(tx.volume);
            if (v <= 0) return;
            consumedIds.add(tx.id);
            if (!distByTank[tx.tankId]) {
                distByTank[tx.tankId] = 0;
                distOrder.push(tx.tankId);
            }
            distByTank[tx.tankId] = round4(distByTank[tx.tankId] + v);
            if (tx.feMeta?.booking521 && !distBooking521ByTank[tx.tankId]) {
                distBooking521ByTank[tx.tankId] = String(tx.feMeta.booking521);
            }
            distBatches.push({ id: tx.id, tankId: tx.tankId, amount: v, batch: tx.batch || '', notes: tx.notes || '' });
            if (idx === 0) d1 = round4(d1 + v);
            else if (idx === 1) d2 = round4(d2 + v);
            else if (idx === 2) d3 = round4(d3 + v);
            else d4 = round4(d4 + v);
        });
        const prevDist = safePrevFe?.distillation || {};
        const prevDist521Map = {};
        (Array.isArray(prevDist.targetTanks) ? prevDist.targetTanks : []).forEach(dt => {
            if (dt?.tankId && dt?.booking521) prevDist521Map[dt.tankId] = String(dt.booking521);
        });
        const distTargets = distOrder.length > 0
            ? distOrder.map(tid => ({ tankId: tid, amount: distByTank[tid], booking521: distBooking521ByTank[tid] || prevDist521Map[tid] || '' }))
            : [{ tankId: profile.defaultAgingTankId, amount: 0, booking521: '' }];
        // Extract molasses supplier if recorded in feMeta, notes, or safePrevFe
        let molFromNotes = '';
        for (const tx of distInTxs) {
            if (tx.feMeta?.molassesSupplier) { molFromNotes = String(tx.feMeta.molassesSupplier).trim(); break; }
            const m = String(tx.notes || '').match(/กากน้ำตาล[^:]*:\s*([^|\n]+)/);
            if (m && m[1]) { molFromNotes = m[1].trim(); break; }
        }
        const distillation = {
            d1, d2, d3, d4,
            targetTankId: distTargets[0].tankId,
            targetTanks: distTargets,
            _sourceBatches: distBatches
        };
        const resolvedMolList = Array.isArray(prevDist.molassesSuppliers) && prevDist.molassesSuppliers.length
            ? prevDist.molassesSuppliers
            : (molFromNotes ? molFromNotes.split(/\s*\+\s*/).map(s => s.trim()).filter(Boolean) : null);
        if (resolvedMolList && resolvedMolList.length) distillation.molassesSuppliers = resolvedMolList;
        const resolvedMolStr = prevDist.molassesSupplier || molFromNotes || '';
        if (resolvedMolStr) distillation.molassesSupplier = resolvedMolStr;

        // B) Transfers (70° transfers, 40° inter-tank transfers, and 111 -> Bottling Buffer dispatches)
        const transfers70 = [];
        const transfers40 = [];
        const dispatchesToBottling = [];
        let prep1Receive = 0;
        let prep2Receive = 0;
        let prep1SapOrder = safePrevFe?.bottling?.prep1?.sapOrder || '';
        let prep2SapOrder = safePrevFe?.bottling?.prep2?.sapOrder || '';

        const processTransferGroup = (grpTxs) => {
            const outs = grpTxs.filter(t => String(t.type || '').toUpperCase() === 'TRANSFER_OUT');
            const ins = grpTxs.filter(t => String(t.type || '').toUpperCase() === 'TRANSFER_IN');
            if (!outs.length || !ins.length) return;

            const allToPrep = ins.every(t => isPrepTank(t.tankId)) && outs.every(t => is40AgingTank(t.tankId));
            const all70 = outs.every(t => is70Tank(t.tankId)) && ins.every(t => is70Tank(t.tankId));
            const all40Inter = outs.every(t => is40AgingTank(t.tankId)) && ins.every(t => is40AgingTank(t.tankId));

            const totalOut = outs.reduce((s, t) => s + (Number(t.volume) || 0), 0);
            const totalIn = ins.reduce((s, t) => s + (Number(t.volume) || 0), 0);
            if (totalOut <= 0 || totalIn <= 0 || Math.abs(totalOut - totalIn) > 0.5) return;

            if (allToPrep) {
                const in1 = ins.filter(t => t.tankId === p1Id).reduce((s, t) => s + (Number(t.volume) || 0), 0);
                const in2 = p2Id ? ins.filter(t => t.tankId === p2Id).reduce((s, t) => s + (Number(t.volume) || 0), 0) : 0;
                prep1Receive = round4(prep1Receive + in1);
                prep2Receive = round4(prep2Receive + in2);
                const ratio1 = totalIn > 0 ? (in1 / totalIn) : 0;
                let rem1 = in1;
                let rem2 = in2;
                outs.forEach((ot, i) => {
                    const ov = round4(ot.volume);
                    let to1 = (i === outs.length - 1) ? round4(rem1) : round4(ov * ratio1);
                    let to2 = round4(ov - to1);
                    if (to2 < 0) { to1 = ov; to2 = 0; }
                    rem1 = round4(rem1 - to1);
                    rem2 = round4(rem2 - to2);
                    const fe = ot.feMeta || {};
                    dispatchesToBottling.push({
                        id: `dp-${ot.id || (dispatchesToBottling.length + 1)}`,
                        tankId: ot.tankId,
                        lineCode: fe.lineCode || extractLineCodeFromNote(ot.notes) || '',
                        toPrep1: to1,
                        toPrep2: to2,
                        sapOrder1: fe.sapOrder1 || extractSapFromNote(ot.notes) || '',
                        sapOrder2: fe.sapOrder2 || ''
                    });
                });
                outs.forEach(t => consumedIds.add(t.id));
                ins.forEach(t => consumedIds.add(t.id));
                return;
            }

            if (all70 || all40Inter) {
                // Pair outs -> ins greedily to preserve exact tank-to-tank flows
                const outRem = outs.map(t => ({ tx: t, rem: round4(t.volume) }));
                const inRem = ins.map(t => ({ tx: t, rem: round4(t.volume) }));
                let oi = 0, ii = 0;
                while (oi < outRem.length && ii < inRem.length) {
                    const take = round4(Math.min(outRem[oi].rem, inRem[ii].rem));
                    if (take > 0.0001) {
                        const oTx = outRem[oi].tx;
                        const iTx = inRem[ii].tx;
                        const fe = oTx.feMeta || iTx.feMeta || {};
                        if (all70) {
                            transfers70.push({
                                id: `t70-${oTx.id}-${ii}`,
                                fromTankId: oTx.tankId,
                                toTankId: iTx.tankId,
                                amount: take,
                                sapOrder: fe.sapOrder || extractSapFromNote(oTx.notes) || ''
                            });
                        } else {
                            const noteStr = String(oTx.notes || iTx.notes || '');
                            const refilt = fe.refiltered !== undefined ? Boolean(fe.refiltered) : /กรองซ้ำ|ขุ่น|refilter/i.test(noteStr);
                            transfers40.push({
                                id: `t40-${oTx.id}-${ii}`,
                                fromTankId: oTx.tankId,
                                toTankId: iTx.tankId,
                                amount: take,
                                reason: fe.reason || (refilt ? 'turbid_refilter' : 'other'),
                                refiltered: refilt,
                                sapOrder: fe.sapOrder || extractSapFromNote(noteStr) || '',
                                note: fe.note !== undefined ? fe.note : noteStr.replace(/^(To|From)\s+[^.]+\.\s*/i, '').trim()
                            });
                        }
                    }
                    outRem[oi].rem = round4(outRem[oi].rem - take);
                    inRem[ii].rem = round4(inRem[ii].rem - take);
                    if (outRem[oi].rem <= 0.0001) oi++;
                    if (inRem[ii].rem <= 0.0001) ii++;
                }
                outs.forEach(t => consumedIds.add(t.id));
                ins.forEach(t => consumedIds.add(t.id));
            }
        };

        byGroup.forEach((grpTxs) => {
            if (grpTxs.some(t => String(t.type || '').toUpperCase().includes('TRANSFER'))) {
                processTransferGroup(grpTxs);
            }
        });

        // C) Bottling Buffer OUT (discharge + floorLoss)
        let prep1Discharge = 0, prep1FloorLoss = 0;
        let prep2Discharge = 0, prep2FloorLoss = 0;
        dayTxs.forEach(tx => {
            if (consumedIds.has(tx.id)) return;
            if (String(tx.type || '').toUpperCase() === 'OUT' && isPrepTank(tx.tankId)) {
                const v = round4(tx.volume);
                const isFloor = tx.feKind === 'FLOOR_LOSS' || /ตกพื้น|floor\s*loss/i.test(String(tx.notes || ''));
                const sap = tx.feMeta?.sapOrder || extractSapFromNote(tx.notes);
                if (tx.tankId === p1Id) {
                    if (isFloor) prep1FloorLoss = round4(prep1FloorLoss + v);
                    else prep1Discharge = round4(prep1Discharge + v);
                    if (sap) prep1SapOrder = sap;
                } else if (p2Id && tx.tankId === p2Id) {
                    if (isFloor) prep2FloorLoss = round4(prep2FloorLoss + v);
                    else prep2Discharge = round4(prep2Discharge + v);
                    if (sap) prep2SapOrder = sap;
                }
                consumedIds.add(tx.id);
            }
        });

        // D) Blending (BLEND_OUT + BLEND_IN)
        const blendOuts = dayTxs.filter(t => !consumedIds.has(t.id) && String(t.type || '').toUpperCase() === 'BLEND_OUT' && !isBlendingVesselId(t.tankId));
        const blendIns = dayTxs.filter(t => !consumedIds.has(t.id) && String(t.type || '').toUpperCase() === 'BLEND_IN' && !isBlendingVesselId(t.tankId));
        const source70Out = {};
        const receive40In = {};
        const srcOrder = [];
        const recvOrder = [];
        const qcByTank = {};
        const batchByTank = {};
        let targetDegree = '40';

        blendOuts.forEach(tx => {
            const v = round4(tx.volume);
            if (v <= 0) return;
            consumedIds.add(tx.id);
            if (!source70Out[tx.tankId]) { source70Out[tx.tankId] = 0; srcOrder.push(tx.tankId); }
            source70Out[tx.tankId] = round4(source70Out[tx.tankId] + v);
        });
        blendIns.forEach(tx => {
            const v = round4(tx.volume);
            if (v <= 0) return;
            consumedIds.add(tx.id);
            if (tx.targetDegree) targetDegree = String(tx.targetDegree);
            if (!receive40In[tx.tankId]) { receive40In[tx.tankId] = 0; recvOrder.push(tx.tankId); }
            receive40In[tx.tankId] = round4(receive40In[tx.tankId] + v);
            if (tx.batch && tx.batch !== '-' && tx.batch !== 'BLEND') {
                batchByTank[tx.tankId] = tx.batch;
            }
            if (tx.qcData && typeof tx.qcData === 'object') {
                const existing = qcByTank[tx.tankId] || {};
                ['degree', 'ph', 'acid', 'aldehyde', 'fusel', 'turbidity'].forEach(k => {
                    if (tx.qcData[k] !== undefined && tx.qcData[k] !== null && String(tx.qcData[k]).trim() !== '') {
                        existing[k] = String(tx.qcData[k]);
                    }
                });
                if (Object.keys(existing).length) qcByTank[tx.tankId] = existing;
            }
        });

        const totalBlend70 = round4(Object.values(source70Out).reduce((s, v) => s + v, 0));
        const totalBlend40 = round4(Object.values(receive40In).reduce((s, v) => s + v, 0));
        const blendGroups = [];
        byGroup.forEach((grpTxs, gk) => {
            const gOuts = grpTxs.filter(t => String(t.type || '').toUpperCase() === 'BLEND_OUT' && !isBlendingVesselId(t.tankId));
            const gIns = grpTxs.filter(t => String(t.type || '').toUpperCase() === 'BLEND_IN' && !isBlendingVesselId(t.tankId));
            if (gOuts.length || gIns.length) {
                blendGroups.push({
                    groupId: gk,
                    outs: gOuts.map(t => ({ tankId: t.tankId, volume: round4(t.volume), batch: t.batch || '' })),
                    ins: gIns.map(t => ({ tankId: t.tankId, volume: round4(t.volume), batch: t.batch || '', targetDegree: t.targetDegree || targetDegree, qcData: t.qcData || null }))
                });
            }
        });

        const perTankBatches = {};
        let estBatches = 0;
        recvOrder.forEach(tid => {
            const v = round4(receive40In[tid]);
            const cnt = Math.max(1, Math.round(v / 30000));
            perTankBatches[tid] = cnt;
            estBatches += cnt;
        });
        if (estBatches === 0 && totalBlend40 > 0) {
            estBatches = Math.max(1, Math.round(totalBlend40 / 30000));
        }
        const sourceTanks70 = srcOrder.map((tid) => {
            const share = totalBlend70 > 0 ? Math.max(1, Math.round((source70Out[tid] / totalBlend70) * estBatches)) : 1;
            return { tankId: tid, batches: share, sapOrderStart: '' };
        });
        // Adjust batch counts sum to match estBatches
        if (sourceTanks70.length > 0 && estBatches > 0) {
            const sumB = sourceTanks70.reduce((s, x) => s + x.batches, 0);
            if (sumB !== estBatches) {
                sourceTanks70[sourceTanks70.length - 1].batches = Math.max(1, sourceTanks70[sourceTanks70.length - 1].batches + (estBatches - sumB));
            }
        }

        // Recover 311 (transfer311), 261 (issue261) & 521 (receiveDoc521) metadata from blend txs if safePrevFe is missing
        const recovered311 = [];
        const recovered261 = [];
        const recoveredTank261 = {};
        let recovered521 = '';
        [...blendOuts, ...blendIns].forEach(tx => {
            const fm = tx.feMeta || {};
            if (Array.isArray(fm.transfer311)) fm.transfer311.forEach(v => { if (v && !recovered311.includes(v)) recovered311.push(String(v)); });
            if (Array.isArray(fm.issue261)) fm.issue261.forEach(v => { if (v && !recovered261.includes(v)) recovered261.push(String(v)); });
            if (fm.tank261 && typeof fm.tank261 === 'object') Object.assign(recoveredTank261, fm.tank261);
            if (tx.type === 'BLEND_IN' && fm.issue261ForTank) recoveredTank261[tx.tankId] = String(fm.issue261ForTank);
            if (fm.receiveDoc521 && !recovered521) recovered521 = String(fm.receiveDoc521);
        });
        const prevTotal261 = safePrevFe?.blending?.totalMatDoc || recovered261.join(', ') || '';
        const prevReceive521 = safePrevFe?.blending?.receiveDoc521 || recovered521 || '';
        const prevTank261 = (safePrevFe?.blending?.tankMatDocs && Object.keys(safePrevFe.blending.tankMatDocs).length)
            ? safePrevFe.blending.tankMatDocs
            : recoveredTank261;
        const prevSap311 = (safePrevFe?.blending?.sapOrders && safePrevFe.blending.sapOrders.length)
            ? safePrevFe.blending.sapOrders
            : recovered311;
        const prevMat261 = (safePrevFe?.blending?.matDocOrders && safePrevFe.blending.matDocOrders.length)
            ? safePrevFe.blending.matDocOrders
            : recovered261;

        const blending = {
            batchCount: estBatches,
            startBatchNo: safePrevFe?.blending?.startBatchNo || 1,
            startBatchNoManual: Boolean(safePrevFe?.blending?.startBatchNoManual),
            lastTankGaugeTe: 1000,
            lastTankGaugeTeManual: false,
            calcMode: 'formula',
            volInputUnit: 'L',
            targetDegree,
            manualAvg70: estBatches > 0 ? round4(totalBlend70 / estBatches) : 17040,
            customVol40: estBatches > 0 ? round4(totalBlend40 / estBatches) : null,
            customVol70: estBatches > 0 ? round4(totalBlend70 / estBatches) : null,
            customVol40_2: null,
            customVol70_2: null,
            rate2BatchIndices: null,
            totalMatDoc: prevTotal261,
            totalMatDocManual: Boolean(safePrevFe?.blending?.totalMatDocManual),
            receiveDoc521: prevReceive521,
            total70UsedLiters: safePrevFe?.blending?.total70UsedLiters ?? null,
            total70UsedManual: Boolean(safePrevFe?.blending?.total70UsedManual),
            customRates: Array.isArray(safePrevFe?.blending?.customRates) ? safePrevFe.blending.customRates : null,
            batchRateMap: Array.isArray(safePrevFe?.blending?.batchRateMap) ? safePrevFe.blending.batchRateMap : null,
            tankMatDocs: prevTank261,
            tankMatDocsManual: safePrevFe?.blending?.tankMatDocsManual || {},
            sourceTanks70,
            receivingTanks40: recvOrder,
            blendingVessels: safePrevFe?.blending?.blendingVessels || [],
            sapOrders: prevSap311,
            matDocOrders: prevMat261,
            blendingIds: safePrevFe?.blending?.blendingIds || [],
            qcByTank,
            batchByTank,
            exactLedger: (totalBlend70 > 0 || totalBlend40 > 0) ? {
                source70Out,
                receive40In,
                perTankBatches,
                total70: totalBlend70,
                total40: totalBlend40,
                groups: blendGroups
            } : null
        };

        // E) Remaining unconsumed transactions on this date (INITIAL_IN, IN to b111, direct OUT, non-standard transfers)
        const indexExtras = dayTxs
            .filter(tx => !consumedIds.has(tx.id))
            .map(tx => ({
                id: tx.id,
                type: String(tx.type || '').toUpperCase(),
                tankId: tx.tankId,
                volume: round4(tx.volume),
                batch: tx.batch || '-',
                targetDegree: tx.targetDegree || '',
                fromTank: tx.fromTank || '',
                toTank: tx.toTank || tx.destinationTank || '',
                notes: tx.notes || '',
                qcData: tx.qcData || null
            }));

        return {
            date: beDate,
            dayNumber: dayNum,
            bottling: {
                prep1: { receive: prep1Receive, discharge: prep1Discharge, floorLoss: prep1FloorLoss, sapOrder: prep1SapOrder },
                prep2: { receive: prep2Receive, discharge: prep2Discharge, floorLoss: prep2FloorLoss, sapOrder: prep2SapOrder }
            },
            dispatchesToBottling,
            blending,
            distillation,
            transfers70,
            transfers40,
            indexExtras,
            _txSig: computeDayTxSignature(dayTxs),
            _projectedFromIndex: true
        };
    }

    function hydrateFrontendStateFromPayload(payload, opts) {
        const options = opts || {};
        const profile = buildFactoryProfile(payload, options.baseMasterTanks || []);
        const safePayload = payload || {};
        const rawTxs = Array.isArray(safePayload.liquor_transactions) ? safePayload.liquor_transactions : [];
        const txs = typeof global.dedupeTransactionsById === 'function'
            ? global.dedupeTransactionsById(rawTxs)
            : (() => {
                const seen = new Set();
                return rawTxs.filter(tx => {
                    if (!tx) return false;
                    const k = (tx.id !== undefined && tx.id !== null && String(tx.id) !== '') ? String(tx.id) : null;
                    if (k && seen.has(k)) return false;
                    if (k) seen.add(k);
                    return true;
                });
            })();
        const normDate = (typeof global.normalizeDateBE === 'function')
            ? global.normalizeDateBE
            : (s => beToCe(s));

        const sortedTxs = [...txs].sort((a, b) => {
            const da = normDate(a.date);
            const db = normDate(b.date);
            if (da !== db) return da.localeCompare(db);
            return (Number(a.id) || 0) - (Number(b.id) || 0);
        });

        const txsByCeDate = new Map();
        sortedTxs.forEach(tx => {
            const d = normDate(tx.date);
            if (!d) return;
            if (!txsByCeDate.has(d)) txsByCeDate.set(d, []);
            txsByCeDate.get(d).push(tx);
        });

        const feMeta = (safePayload.planning_data && typeof safePayload.planning_data.frontendMeta === 'object' && safePayload.planning_data.frontendMeta)
            ? safePayload.planning_data.frontendMeta
            : {};
        const feDaysMeta = (feMeta.days && typeof feMeta.days === 'object') ? feMeta.days : {};

        // Collect all dates (union of index.html dates + Frontend extra working dates)
        const allBeDatesSet = new Set();
        txsByCeDate.forEach((_, ceD) => allBeDatesSet.add(ceToBe(ceD)));
        Object.keys(feDaysMeta).forEach(beD => {
            if (/^\d{4}-\d{2}-\d{2}$/.test(beD)) allBeDatesSet.add(beD);
        });

        const sortedBeDates = Array.from(allBeDatesSet).sort();
        const days = {};
        const dayOpeningByDate = {};

        // Running balance matching index.html's recalculateState() exact arithmetic
        const runningBal = {};
        profile.masterTanks.forEach(t => { runningBal[t.id] = 0; });

        sortedBeDates.forEach(beD => {
            const ceD = beToCe(beD);
            const dayTxs = txsByCeDate.get(ceD) || [];
            // Snapshot opening balance BEFORE this date's transactions
            dayOpeningByDate[beD] = { ...runningBal };

            const sig = computeDayTxSignature(dayTxs);
            const savedMetaDay = feDaysMeta[beD];
            if (savedMetaDay && savedMetaDay._txSig === sig) {
                const clonedDay = JSON.parse(JSON.stringify(savedMetaDay));
                // Always refresh QC data from live BLEND_IN txs in case Lab updated QC in dashboard/index
                const liveQc = {};
                dayTxs.forEach(tx => {
                    if (String(tx.type || '').toUpperCase() === 'BLEND_IN' && tx.qcData && typeof tx.qcData === 'object') {
                        const q = liveQc[tx.tankId] || {};
                        ['degree', 'ph', 'acid', 'aldehyde', 'fusel', 'turbidity'].forEach(k => {
                            if (tx.qcData[k] !== undefined && tx.qcData[k] !== null && String(tx.qcData[k]).trim() !== '') {
                                q[k] = String(tx.qcData[k]);
                            }
                        });
                        if (Object.keys(q).length) liveQc[tx.tankId] = q;
                    }
                });
                if (Object.keys(liveQc).length) {
                    if (!clonedDay.blending) clonedDay.blending = {};
                    clonedDay.blending.qcByTank = { ...(clonedDay.blending.qcByTank || {}), ...liveQc };
                }
                days[beD] = clonedDay;
            } else {
                days[beD] = projectSingleDayFromTxs(beD, dayTxs, profile, savedMetaDay);
            }

            // Advance running balance identically to index.html recalculateState()
            dayTxs.forEach(tx => {
                const tid = tx.tankId;
                if (!tid) return;
                if (runningBal[tid] === undefined) runningBal[tid] = 0;
                const v = parseFloat(tx.volume) || 0;
                const tp = String(tx.type || '').toUpperCase();
                if (tp === 'IN' || tp === 'INITIAL_IN' || tp === 'TRANSFER_IN' || tp === 'BLEND_IN') {
                    runningBal[tid] = round4(runningBal[tid] + v);
                } else if (tp === 'OUT' || tp === 'TRANSFER_OUT' || tp === 'BLEND_OUT') {
                    runningBal[tid] = round4(runningBal[tid] - v);
                    if (Math.abs(runningBal[tid]) < 0.001 || runningBal[tid] < 0) runningBal[tid] = 0;
                }
            });
        });

        // If factory has zero dates yet (e.g., brand-new factory like ms-ttd), create today's empty record
        if (sortedBeDates.length === 0) {
            const todayBe = ceToBe(new Date().toISOString().slice(0, 10));
            days[todayBe] = projectSingleDayFromTxs(todayBe, [], profile, null);
            dayOpeningByDate[todayBe] = { ...runningBal };
            sortedBeDates.push(todayBe);
        }

        // Monthly auto-reset (starts at 1 on the 1st of every month) & sequential carry-over through month end
        let prevBatchMonthKey = '';
        let nextMonthlyBatchNo = 1;
        sortedBeDates.forEach(beD => {
            const mKey = String(beD || '').slice(0, 7);
            const isDayOne = String(beD || '').slice(8, 10) === '01';
            if (mKey !== prevBatchMonthKey || isDayOne) {
                prevBatchMonthKey = mKey;
                nextMonthlyBatchNo = 1;
            }
            const dObj = days[beD];
            if (!dObj || !dObj.blending) return;
            const isManual = dObj.blending.startBatchNoManual === true;
            if (!isManual) {
                dObj.blending.startBatchNo = nextMonthlyBatchNo;
                dObj.blending.startBatchNoManual = false;
            }
            const effStart = isManual
                ? (parseInt(dObj.blending.startBatchNo, 10) || nextMonthlyBatchNo)
                : nextMonthlyBatchNo;
            nextMonthlyBatchNo = effStart + Math.max(0, parseInt(dObj.blending.batchCount, 10) || 0);
        });

        // Opening balances at start of timeline (all 0 when timeline begins with INITIAL_IN / historical IN)
        const openingBalances = {};
        profile.masterTanks.forEach(t => { openingBalances[t.id] = 0; });

        // Hold tanks synced from tank_config[tid].hold (plus legacy feMeta.holdTanks)
        const holdTanks = {};
        const tc = (safePayload.tank_config && typeof safePayload.tank_config === 'object') ? safePayload.tank_config : {};
        Object.entries(tc).forEach(([tid, cfg]) => {
            if (cfg && cfg.hold) {
                holdTanks[tid] = { held: true, reason: cfg.holdReason || cfg.note || 'ติดสถานะ Hold' };
            }
        });
        if (feMeta.holdTanks && typeof feMeta.holdTanks === 'object') {
            Object.entries(feMeta.holdTanks).forEach(([tid, hv]) => {
                if (hv && hv.held && !holdTanks[tid]) holdTanks[tid] = { held: true, reason: hv.reason || '' };
            });
        }

        const latestBeDate = sortedBeDates[sortedBeDates.length - 1];

        return {
            profile,
            days,
            dayOpeningByDate,
            finalIndexBalances: runningBal,
            openingBalances,
            holdTanks,
            tankConfigs: (feMeta.tankConfigs && typeof feMeta.tankConfigs === 'object') ? JSON.parse(JSON.stringify(feMeta.tankConfigs)) : {},
            molassesSuppliers: Array.isArray(feMeta.molassesSuppliers) && feMeta.molassesSuppliers.length ? JSON.parse(JSON.stringify(feMeta.molassesSuppliers)) : null,
            tankLotHistory: (feMeta.tankLotHistory && typeof feMeta.tankLotHistory === 'object') ? JSON.parse(JSON.stringify(feMeta.tankLotHistory)) : {},
            pctLiquorConfig: (feMeta.pctLiquorConfig && typeof feMeta.pctLiquorConfig === 'object') ? JSON.parse(JSON.stringify(feMeta.pctLiquorConfig)) : null,
            activeDate: (options.preferredActiveDate && days[options.preferredActiveDate]) ? options.preferredActiveDate : latestBeDate,
            setupCompleted: Boolean(safePayload.initialized || txs.length > 0),
            txCount: txs.length
        };
    }

    // Simulate FIFO tank layers up to (strictly before) ceDate so emitted TRANSFER_IN / BLEND_IN carry authentic sourceLayers
    function simulateLayersBeforeDate(allTxs, targetCeDate, keepSameDayExtraIds) {
        const normDate = (typeof global.normalizeDateBE === 'function') ? global.normalizeDateBE : beToCe;
        const layersByTank = {};
        const sorted = [...allTxs]
            .filter(tx => {
                const d = normDate(tx.date);
                if (d < targetCeDate) return true;
                if (d === targetCeDate && keepSameDayExtraIds.has(tx.id)) return true;
                return false;
            })
            .sort((a, b) => {
                const da = normDate(a.date);
                const db = normDate(b.date);
                if (da !== db) return da.localeCompare(db);
                return (Number(a.id) || 0) - (Number(b.id) || 0);
            });

        const pushIn = (tx) => {
            const tid = tx.tankId;
            if (!tid) return;
            if (!layersByTank[tid]) layersByTank[tid] = [];
            if (Array.isArray(tx.sourceLayers) && tx.sourceLayers.length > 0 && tx.type !== 'BLEND_IN') {
                tx.sourceLayers.forEach(l => {
                    const lv = parseFloat(l.volume || 0);
                    if (lv > 0.0001) {
                        layersByTank[tid].push({ batch: l.batch || tx.batch || '-', volume: lv, date: l.date || tx.date, qcData: l.qcData, targetDegree: tx.targetDegree || l.targetDegree });
                    }
                });
            } else {
                const v = parseFloat(tx.volume || 0);
                if (v > 0.0001) {
                    layersByTank[tid].push({ batch: tx.batch || '-', volume: v, date: tx.date, qcData: tx.qcData, targetDegree: tx.targetDegree });
                }
            }
        };

        const pullOut = (tid, amount) => {
            const extracted = [];
            let rem = parseFloat(amount) || 0;
            const arr = layersByTank[tid] || [];
            while (rem > 0.0001 && arr.length > 0) {
                const head = arr[0];
                const take = Math.min(head.volume, rem);
                if (take > 0.0001) {
                    extracted.push({ tankId: tid, fromTank: tid, batch: head.batch, volume: round4(take), date: head.date, qcData: head.qcData, targetDegree: head.targetDegree });
                }
                if (head.volume > rem + 0.0001) {
                    head.volume = round4(head.volume - rem);
                    rem = 0;
                } else {
                    rem = round4(rem - head.volume);
                    arr.shift();
                }
            }
            return extracted;
        };

        sorted.forEach(tx => {
            const tp = String(tx.type || '').toUpperCase();
            if (tp === 'IN' || tp === 'INITIAL_IN' || tp === 'TRANSFER_IN' || tp === 'BLEND_IN') pushIn(tx);
            else if (tp === 'OUT' || tp === 'TRANSFER_OUT' || tp === 'BLEND_OUT') pullOut(tx.tankId, tx.volume);
        });

        return { layersByTank, pushIn, pullOut };
    }

    function nextSequentialIds(existingTxs, count) {
        let maxId = 0;
        for (let i = 0; i < existingTxs.length; i++) {
            const n = Number(existingTxs[i].id);
            if (Number.isFinite(n) && n > maxId) maxId = n;
        }
        const start = Math.max(maxId, Date.now()) + 1;
        const out = [];
        for (let i = 0; i < count; i++) out.push(start + i);
        return out;
    }

    function ensureFrontendMeta(payload) {
        if (!payload.planning_data || typeof payload.planning_data !== 'object') {
            payload.planning_data = { highSupply: 0, highUsage: 0, deg40Usage: 0, deg35Usage: 0, deg30Usage: 0, deg28Usage: 0 };
        }
        if (!payload.planning_data.frontendMeta || typeof payload.planning_data.frontendMeta !== 'object') {
            payload.planning_data.frontendMeta = { version: 1, days: {}, tankConfigs: {}, holdTanks: {}, tankLotHistory: {}, molassesSuppliers: null, pctLiquorConfig: null };
        }
        if (!payload.planning_data.frontendMeta.days || typeof payload.planning_data.frontendMeta.days !== 'object') {
            payload.planning_data.frontendMeta.days = {};
        }
        return payload.planning_data.frontendMeta;
    }

    function commitFrontendDayToPayload(basePayload, beDateKey, day, blendingPlan, distTargets, appState, profile) {
        const payload = JSON.parse(JSON.stringify(basePayload || {}));
        const allTxs = Array.isArray(payload.liquor_transactions) ? payload.liquor_transactions : [];
        const normDate = (typeof global.normalizeDateBE === 'function') ? global.normalizeDateBE : beToCe;
        const ceDate = beToCe(beDateKey);

        // Preserve any indexExtras on this date (INITIAL_IN, direct non-buffer OUT, etc.)
        const extraIdSet = new Set((day.indexExtras || []).map(x => x.id));
        const keptOtherTxs = [];
        const keptSameDayExtras = [];
        const prevSameDayTxs = [];

        allTxs.forEach(tx => {
            if (normDate(tx.date) !== ceDate) {
                keptOtherTxs.push(tx);
            } else {
                prevSameDayTxs.push(tx);
                if (extraIdSet.has(tx.id) || String(tx.type || '').toUpperCase() === 'INITIAL_IN') {
                    keptSameDayExtras.push(tx);
                }
            }
        });

        // Preserve previously recorded QC and Batch codes from index.html/dashboard.html on this date
        const prevQcByTank = {};
        const prevBatchByTypeTank = {};
        prevSameDayTxs.forEach(tx => {
            const tp = String(tx.type || '').toUpperCase();
            if (tx.qcData && typeof tx.qcData === 'object') {
                const hasVal = Object.values(tx.qcData).some(v => v !== '' && v !== null && v !== undefined);
                if (hasVal) prevQcByTank[tx.tankId] = tx.qcData;
            }
            if (tx.batch && tx.batch !== '-' && tx.batch !== 'BLEND' && tx.batch !== 'TRANSFER') {
                prevBatchByTypeTank[`${tp}::${tx.tankId}`] = tx.batch;
            }
        });

        const sim = simulateLayersBeforeDate(allTxs, ceDate, new Set(keptSameDayExtras.map(t => t.id)));
        const generated = [];
        const nowIso = new Date().toISOString();
        let nextIdVal = nextSequentialIds(allTxs, 1)[0];
        const allocId = () => nextIdVal++;
        let groupSeed = Date.now();
        const allocGroup = () => ++groupSeed;

        const p1Id = profile.prep1TankId;
        const p2Id = profile.prep2TankId;

        // 1) Step 4.1 Distillation IN (70°)
        const dist = day.distillation || {};
        const dVals = [Number(dist.d1) || 0, Number(dist.d2) || 0, Number(dist.d3) || 0, Number(dist.d4) || 0];
        const dSum = round4(dVals.reduce((a, b) => a + b, 0));
        const validTargets = (Array.isArray(distTargets) ? distTargets : []).filter(dt => dt.tankId && (Number(dt.amount) || 0) > 0);
        const molText = Array.isArray(dist.molassesSuppliers) && dist.molassesSuppliers.length
            ? dist.molassesSuppliers.join(' + ')
            : (dist.molassesSupplier || '');

        if (validTargets.length > 0) {
            const distGroup = allocGroup();
            const usePerReceiver = validTargets.length === 1 && Math.abs(Number(validTargets[0].amount) - dSum) < 0.05 && dVals.some(v => v > 0);
            if (usePerReceiver) {
                const tid = validTargets[0].tankId;
                const b521 = String(validTargets[0].booking521 || '').trim();
                const tDeg = String(profile?.tankById?.[tid]?.degreeKey || '70');
                const savedBatches = Array.isArray(dist._sourceBatches) ? dist._sourceBatches : [];
                let seq = 0;
                dVals.forEach((dv, i) => {
                    if (dv <= 0) return;
                    seq++;
                    const batch = savedBatches[seq - 1]?.batch || makeIndexBatchCode(ceDate, 'G', seq);
                    const tx = {
                        id: allocId(),
                        date: ceDate,
                        tankId: tid,
                        type: 'IN',
                        volume: round4(dv),
                        batch,
                        targetDegree: tDeg,
                        notes: `D${i + 1}${b521 ? ` • ใบจอง(521): ${b521}` : ''}${molText ? ` • กากน้ำตาล: ${molText}` : ''}`,
                        relatedGroup: distGroup,
                        createdAt: nowIso,
                        feSource: 'frontend',
                        ...(b521 ? { feMeta: { booking521: b521 } } : {})
                    };
                    generated.push(tx);
                    sim.pushIn(tx);
                });
            } else {
                validTargets.forEach((dt, idx) => {
                    const amt = round4(dt.amount);
                    if (amt <= 0) return;
                    const b521 = String(dt.booking521 || '').trim();
                    const tDeg = String(profile?.tankById?.[dt.tankId]?.degreeKey || '70');
                    const batch = prevBatchByTypeTank[`IN::${dt.tankId}`] || makeIndexBatchCode(ceDate, 'G', idx + 1);
                    const tx = {
                        id: allocId(),
                        date: ceDate,
                        tankId: dt.tankId,
                        type: 'IN',
                        volume: amt,
                        batch,
                        targetDegree: tDeg,
                        notes: `รับกลั่น D1–D4${b521 ? ` • ใบจอง(521): ${b521}` : ''}${molText ? ` • กากน้ำตาล: ${molText}` : ''}`,
                        relatedGroup: distGroup,
                        createdAt: nowIso,
                        feSource: 'frontend',
                        ...(b521 ? { feMeta: { booking521: b521 } } : {})
                    };
                    generated.push(tx);
                    sim.pushIn(tx);
                });
            }
        }

        // 2) Step 4.2 Transfers 70° (or other raw spirit)
        (day.transfers70 || []).forEach(tr => {
            const amt = round4(tr.amount);
            if (amt <= 0 || !tr.fromTankId || !tr.toTankId || tr.fromTankId === tr.toTankId) return;
            const grp = allocGroup();
            const extracted = sim.pullOut(tr.fromTankId, amt);
            const batchStr = [...new Set(extracted.map(l => l.batch).filter(b => b && b !== '-'))].join(', ') || 'TRANSFER';
            const sapNote = tr.sapOrder ? `SAP: ${tr.sapOrder}` : '';
            const degFrom = String(profile?.tankById?.[tr.fromTankId]?.degreeKey || '70');
            const degTo = String(profile?.tankById?.[tr.toTankId]?.degreeKey || degFrom);
            const outTx = {
                id: allocId(),
                date: ceDate,
                tankId: tr.fromTankId,
                toTank: tr.toTankId,
                destinationTank: tr.toTankId,
                type: 'TRANSFER_OUT',
                volume: amt,
                batch: batchStr,
                targetDegree: degFrom,
                notes: `To ${tr.toTankId}.${sapNote ? ' ' + sapNote : ''}`,
                relatedGroup: grp,
                feSource: 'frontend',
                feMeta: { sapOrder: tr.sapOrder || '' }
            };
            const inTx = {
                id: allocId(),
                date: ceDate,
                tankId: tr.toTankId,
                fromTank: tr.fromTankId,
                type: 'TRANSFER_IN',
                volume: amt,
                batch: batchStr,
                sourceLayers: extracted,
                targetDegree: degTo,
                notes: `From ${tr.fromTankId}.${sapNote ? ' ' + sapNote : ''}`,
                relatedGroup: grp,
                createdAt: nowIso,
                feSource: 'frontend',
                feMeta: { sapOrder: tr.sapOrder || '' }
            };
            generated.push(outTx, inTx);
            sim.pushIn(inTx);
        });

        // 3) Step 3 Blending (BLEND_OUT + BLEND_IN)
        const bl = day.blending || {};
        const targetDeg = String(bl.targetDegree || '40');
        const qcByTank = (bl.qcByTank && typeof bl.qcByTank === 'object') ? bl.qcByTank : {};
        const batchByTank = (bl.batchByTank && typeof bl.batchByTank === 'object') ? bl.batchByTank : {};
        const src70Map = bl.exactLedger ? bl.exactLedger.source70Out : (blendingPlan?.source70Out || {});
        const recv40Map = {};
        if (bl.exactLedger) {
            Object.entries(bl.exactLedger.receive40In || {}).forEach(([tid, v]) => {
                if (round4(v) > 0) recv40Map[tid] = round4(v);
            });
        } else if (blendingPlan && blendingPlan.tankFlow) {
            Object.entries(blendingPlan.tankFlow).forEach(([tid, tf]) => {
                const net = round4(tf.netReceive);
                if (net > 0) recv40Map[tid] = net;
            });
        }

        const srcEntries = Object.entries(src70Map).filter(([, v]) => round4(v) > 0);
        const recvEntries = Object.entries(recv40Map).filter(([, v]) => round4(v) > 0);

        if (srcEntries.length > 0 && recvEntries.length > 0) {
            const blendGroup = allocGroup();
            let poolLayers = [];
            const srcNames = srcEntries.map(([tid]) => tid).join(' & ');
            const planBatches = Array.isArray(blendingPlan?.batches) ? blendingPlan.batches : [];
            const all311 = [...new Set([
                ...(bl.sapOrders || []).map(v => String(v || '').trim()),
                ...planBatches.map(b => String(b?.sapOrder || '').trim())
            ].filter(Boolean))];
            const all261From37 = [...new Set([
                ...(bl.matDocOrders || []).map(v => String(v || '').trim()),
                ...planBatches.map(b => String(b?.matDoc || '').trim())
            ].filter(Boolean))];
            const tank261Map = {};
            recvEntries.forEach(([tid]) => {
                const fromBatches = [...new Set(planBatches
                    .filter(b => Array.isArray(b.allocations) && b.allocations.some(a => a.tankId === tid))
                    .map(b => String(b.matDoc || '').trim())
                    .filter(Boolean))];
                const manualVal = String(bl.tankMatDocs?.[tid] || '').trim();
                const eff261 = (bl.tankMatDocsManual?.[tid] && manualVal) ? manualVal : (fromBatches.join(', ') || manualVal);
                if (eff261) tank261Map[tid] = eff261;
            });
            const total261 = String(bl.totalMatDoc || '').trim() || all261From37.join(', ') || Object.values(tank261Map).filter(Boolean).join(', ');
            const doc311Str = all311.join(', ');
            const highDegSourceSnapshots = [];

            srcEntries.forEach(([tid, vol], idx) => {
                const vOut = round4(vol);
                const extracted = sim.pullOut(tid, vOut);
                const srcRep = global.StockMSAging?.computeRepresentativeAging
                    ? global.StockMSAging.computeRepresentativeAging(extracted, ceDate)
                    : null;
                if (srcRep && srcRep.repDate) {
                    highDegSourceSnapshots.push({
                        tankId: tid,
                        repDate: srcRep.repDate,
                        oldestDate: srcRep.oldestDate,
                        repCode: srcRep.repCode,
                        ageAtBlendDays: srcRep.repAgeDays,
                        volume: vOut
                    });
                }
                poolLayers = poolLayers.concat(extracted);
                const bStr = [...new Set(extracted.map(l => l.batch).filter(b => b && b !== '-'))].join(', ') || 'BLEND';
                const outNoteParts = [
                    doc311Str ? `ใบโอน(311): ${doc311Str}` : '',
                    total261 ? `ใบตัด(261): ${total261}` : '',
                    srcRep?.repShortTH ? `ตัวแทนอายุบ่ม: ${srcRep.repShortTH}` : ''
                ].filter(Boolean).join(' • ');
                generated.push({
                    id: allocId(),
                    date: ceDate,
                    tankId: tid,
                    type: 'BLEND_OUT',
                    volume: vOut,
                    batch: bStr,
                    targetDegree: String(extracted[0]?.targetDegree || profile?.tankById?.[tid]?.degreeKey || '70'),
                    notes: `Blend Series OUT${idx > 0 ? ` (Tank ${idx + 1})` : ''}.${outNoteParts ? ' ' + outNoteParts : ''}`,
                    relatedGroup: blendGroup,
                    feSource: 'frontend',
                    feMeta: {
                        transfer311: all311,
                        issue261: all261From37,
                        totalIssue261: total261,
                        tank261: tank261Map,
                        highDegRepDate: srcRep?.repDate || ''
                    }
                });
            });

            const totalRecv = recvEntries.reduce((s, [, v]) => s + round4(v), 0);
            recvEntries.forEach(([tid, vol]) => {
                const vIn = round4(vol);
                const ratio = totalRecv > 0 ? (vIn / totalRecv) : 0;
                const tankNum = String(tid).split('/')[0];
                const batch = batchByTank[tid] || prevBatchByTypeTank[`BLEND_IN::${tid}`] || makeIndexBatchCode(ceDate, 'I', tankNum);
                const distLayers = poolLayers
                    .map(l => ({
                        ...l,
                        volume: round4(l.volume * ratio),
                        batch,
                        sourceBatch: l.batch,
                        sourceTankId: l.tankId || l.fromTank,
                        sourceDate: l.date
                    }))
                    .filter(l => l.volume > 0.0001);
                const tank261 = tank261Map[tid] || total261;
                const tank311 = [...new Set(planBatches
                    .filter(b => Array.isArray(b.allocations) && b.allocations.some(a => a.tankId === tid))
                    .map(b => String(b.sapOrder || '').trim())
                    .filter(Boolean))];
                const eff311List = tank311.length ? tank311 : all311;
                const receive521 = String(bl.receiveDoc521 || '').trim();
                const tankNoteParts = [
                    eff311List.length ? `ใบโอน(311): ${eff311List.join(', ')}` : '',
                    tank261 ? `ใบตัด(261): ${tank261}` : '',
                    receive521 ? `ใบรับ(521): ${receive521}` : ''
                ].filter(Boolean).join(' • ');
                const rawQc = qcByTank[tid] || prevQcByTank[tid] || null;
                const qcData = rawQc ? {
                    degree: rawQc.degree ?? '',
                    ph: rawQc.ph ?? '',
                    acid: rawQc.acid ?? '',
                    aldehyde: rawQc.aldehyde ?? '',
                    fusel: rawQc.fusel ?? '',
                    turbidity: rawQc.turbidity ?? ''
                } : { degree: '', ph: '', acid: '', aldehyde: '', fusel: '', turbidity: '' };

                const inTx = {
                    id: allocId(),
                    date: ceDate,
                    tankId: tid,
                    type: 'BLEND_IN',
                    volume: vIn,
                    batch,
                    sourceLayers: distLayers,
                    notes: `Blend ${targetDeg}° from ${srcNames}.${tankNoteParts ? ' ' + tankNoteParts : ''}`,
                    relatedGroup: blendGroup,
                    qcData,
                    targetDegree: targetDeg,
                    createdAt: nowIso,
                    feSource: 'frontend',
                    feMeta: {
                        transfer311: eff311List,
                        issue261: tank261 ? tank261.split(',').map(s => s.trim()).filter(Boolean) : all261From37,
                        issue261ForTank: tank261 || '',
                        totalIssue261: total261,
                        receiveDoc521: receive521,
                        highDegSources: highDegSourceSnapshots
                    }
                };
                generated.push(inTx);
                sim.pushIn(inTx);
            });
        }

        // 4) Step 4.3 Inter-Tank Finished Spirit Transfers (40° / 35° / 30° / 28° / custom)
        (day.transfers40 || []).forEach(tr => {
            const amt = round4(tr.amount);
            if (amt <= 0 || !tr.fromTankId || !tr.toTankId || tr.fromTankId === tr.toTankId) return;
            const grp = allocGroup();
            const extracted = sim.pullOut(tr.fromTankId, amt);
            const batchStr = [...new Set(extracted.map(l => l.batch).filter(b => b && b !== '-'))].join(', ') || 'TRANSFER';
            const detailNote = [tr.refiltered ? 'กรองซ้ำ' : '', tr.sapOrder ? `SAP: ${tr.sapOrder}` : '', tr.note || ''].filter(Boolean).join(' • ');
            const degFrom = String(extracted[0]?.targetDegree || profile?.tankById?.[tr.fromTankId]?.degreeKey || '40');
            const degTo = String(profile?.tankById?.[tr.toTankId]?.degreeKey || degFrom);
            const outTx = {
                id: allocId(),
                date: ceDate,
                tankId: tr.fromTankId,
                toTank: tr.toTankId,
                destinationTank: tr.toTankId,
                type: 'TRANSFER_OUT',
                volume: amt,
                batch: batchStr,
                targetDegree: degFrom,
                notes: `To ${tr.toTankId}.${detailNote ? ' ' + detailNote : ''}`,
                relatedGroup: grp,
                feSource: 'frontend',
                feMeta: { reason: tr.reason || 'other', refiltered: !!tr.refiltered, sapOrder: tr.sapOrder || '', note: tr.note || '' }
            };
            const inTx = {
                id: allocId(),
                date: ceDate,
                tankId: tr.toTankId,
                fromTank: tr.fromTankId,
                type: 'TRANSFER_IN',
                volume: amt,
                batch: batchStr,
                sourceLayers: extracted,
                targetDegree: degTo,
                notes: `From ${tr.fromTankId}.${detailNote ? ' ' + detailNote : ''}`,
                relatedGroup: grp,
                createdAt: nowIso,
                feSource: 'frontend',
                feMeta: { reason: tr.reason || 'other', refiltered: !!tr.refiltered, sapOrder: tr.sapOrder || '', note: tr.note || '' }
            };
            generated.push(outTx, inTx);
            sim.pushIn(inTx);
        });

        // 5) Step 1 Dispatch to Bottling (Building 111 -> Bottling Buffer Prep1 / Prep2)
        const dispatchBySrc = {};
        const dispatchMetaBySrc = {};
        let dpSum1 = 0, dpSum2 = 0;
        (day.dispatchesToBottling || []).forEach(dp => {
            const v1 = round4(dp.toPrep1);
            const v2 = round4(dp.toPrep2);
            const sum = round4(v1 + v2);
            if (!dp.tankId || sum <= 0) return;
            dispatchBySrc[dp.tankId] = round4((dispatchBySrc[dp.tankId] || 0) + sum);
            if (!dispatchMetaBySrc[dp.tankId]) {
                dispatchMetaBySrc[dp.tankId] = { lineCodes: [], sapOrders1: [], sapOrders2: [], lineCode: '', sapOrder1: '', sapOrder2: '' };
            }
            const dm = dispatchMetaBySrc[dp.tankId];
            if (dp.lineCode && !dm.lineCodes.includes(dp.lineCode)) dm.lineCodes.push(dp.lineCode);
            if (dp.sapOrder1 && !dm.sapOrders1.includes(dp.sapOrder1)) dm.sapOrders1.push(dp.sapOrder1);
            if (dp.sapOrder2 && !dm.sapOrders2.includes(dp.sapOrder2)) dm.sapOrders2.push(dp.sapOrder2);
            dm.lineCode = dm.lineCodes.join(', ');
            dm.sapOrder1 = dm.sapOrders1.join(', ');
            dm.sapOrder2 = dm.sapOrders2.join(', ');
            dpSum1 = round4(dpSum1 + v1);
            dpSum2 = round4(dpSum2 + v2);
        });

        const bot = day.bottling || { prep1: {}, prep2: {} };
        const rawRec1 = round4(bot.prep1?.receive);
        const rawRec2 = p2Id ? round4(bot.prep2?.receive) : 0;
        const srcDpEntries = Object.entries(dispatchBySrc).filter(([, v]) => v > 0);
        const rec1 = (rawRec1 > 0 || !srcDpEntries.length) ? rawRec1 : dpSum1;
        const rec2 = p2Id ? ((rawRec2 > 0 || !srcDpEntries.length) ? rawRec2 : dpSum2) : 0;
        const destDpEntries = [];
        if (rec1 > 0 && p1Id) destDpEntries.push([p1Id, rec1]);
        if (rec2 > 0 && p2Id) destDpEntries.push([p2Id, rec2]);

        if (srcDpEntries.length > 0 && destDpEntries.length > 0) {
            const grp = allocGroup();
            let poolLayers = [];
            const outBatches = [];
            const destNames = destDpEntries.map(([tid]) => tid).join(', ');
            const srcNames = srcDpEntries.map(([tid]) => tid).join(', ');
            const extractedBySrc = {};

            srcDpEntries.forEach(([tid, vol]) => {
                const extracted = sim.pullOut(tid, vol);
                extractedBySrc[tid] = extracted;
                poolLayers = poolLayers.concat(extracted);
                const bStr = [...new Set(extracted.map(l => l.batch).filter(b => b && b !== '-'))].join(', ') || 'TRANSFER';
                outBatches.push(bStr);
            });
            const combinedBatch = [...new Set(outBatches)].join(' | ');
            const totalSrcDp = srcDpEntries.reduce((s, [, v]) => s + v, 0);

            srcDpEntries.forEach(([tid, vol]) => {
                const meta = dispatchMetaBySrc[tid] || {};
                const srcExtracted = extractedBySrc[tid] || [];
                const srcDeg = String(srcExtracted[0]?.targetDegree || profile?.tankById?.[tid]?.degreeKey || '40');
                const sapAll = [...new Set([meta.sapOrder1, meta.sapOrder2].filter(Boolean))].join(', ');
                const noteExtra = [meta.lineCode ? `สาย ${meta.lineCode}` : '', sapAll ? `SAP: ${sapAll}` : ''].filter(Boolean).join(' • ');
                const dispRep = global.StockMSAging?.computeRepresentativeAging
                    ? global.StockMSAging.computeRepresentativeAging(srcExtracted, ceDate)
                    : null;
                generated.push({
                    id: allocId(),
                    date: ceDate,
                    tankId: tid,
                    toTank: destNames,
                    destinationTank: destNames,
                    type: 'TRANSFER_OUT',
                    volume: vol,
                    batch: combinedBatch,
                    targetDegree: srcDeg,
                    notes: `To ${destNames}.${noteExtra ? ' ' + noteExtra : ''}`,
                    relatedGroup: grp,
                    feSource: 'frontend',
                    feMeta: {
                        ...meta,
                        finishedRepDate: dispRep?.repDate || '',
                        finishedOldestDate: dispRep?.oldestDate || ''
                    }
                });
            });

            destDpEntries.forEach(([tid, vol]) => {
                const ratio = totalSrcDp > 0 ? (vol / totalSrcDp) : 0;
                const distLayers = poolLayers.map(l => ({ ...l, volume: round4(l.volume * ratio) })).filter(l => l.volume > 0.0001);
                const destDeg = String(distLayers[0]?.targetDegree || profile?.tankById?.[tid]?.degreeKey || '40');
                const inTx = {
                    id: allocId(),
                    date: ceDate,
                    tankId: tid,
                    fromTank: srcNames,
                    type: 'TRANSFER_IN',
                    volume: vol,
                    batch: combinedBatch,
                    sourceLayers: distLayers,
                    targetDegree: destDeg,
                    notes: `From ${srcNames}.`,
                    relatedGroup: grp,
                    createdAt: nowIso,
                    feSource: 'frontend'
                };
                generated.push(inTx);
                sim.pushIn(inTx);
            });
        } else if (srcDpEntries.length === 0 && destDpEntries.length > 0) {
            // Manual receive entered in Step 2 without Step 1 dispatch rows
            destDpEntries.forEach(([tid, vol]) => {
                const destDeg = String(profile?.tankById?.[tid]?.degreeKey || '40');
                const tx = {
                    id: allocId(),
                    date: ceDate,
                    tankId: tid,
                    type: 'TRANSFER_IN',
                    volume: vol,
                    batch: 'TRANSFER',
                    targetDegree: destDeg,
                    notes: 'รับลงถังรอบรรจุ (Frontend Step 2)',
                    relatedGroup: allocGroup(),
                    createdAt: nowIso,
                    feSource: 'frontend'
                };
                generated.push(tx);
                sim.pushIn(tx);
            });
        }

        // 6) Step 2 Bottling Discharge & Floor Loss (OUT)
        const emitBottlingOut = (tid, prepObj) => {
            if (!tid || !prepObj) return;
            const disch = round4(prepObj.discharge);
            const fl = round4(prepObj.floorLoss);
            const sap = prepObj.sapOrder || '';
            if (disch > 0) {
                const ext = sim.pullOut(tid, disch);
                const bStr = [...new Set(ext.map(l => l.batch).filter(b => b && b !== '-'))].join(', ') || '-';
                const outDeg = String(ext[0]?.targetDegree || profile?.tankById?.[tid]?.degreeKey || '40');
                const outRep = global.StockMSAging?.computeRepresentativeAging
                    ? global.StockMSAging.computeRepresentativeAging(ext, ceDate)
                    : null;
                generated.push({
                    id: allocId(),
                    date: ceDate,
                    tankId: tid,
                    type: 'OUT',
                    volume: disch,
                    batch: bStr,
                    targetDegree: outDeg,
                    extractedLayers: ext,
                    notes: sap ? `จ่ายบรรจุ SAP: ${sap}` : '',
                    relatedGroup: allocGroup(),
                    feSource: 'frontend',
                    feMeta: { sapOrder: sap, finishedRepDate: outRep?.repDate || '' }
                });
            }
            if (fl > 0) {
                const extFl = sim.pullOut(tid, fl);
                const bStrFl = [...new Set(extFl.map(l => l.batch).filter(b => b && b !== '-'))].join(', ') || '-';
                const outDegFl = String(extFl[0]?.targetDegree || profile?.tankById?.[tid]?.degreeKey || '40');
                generated.push({
                    id: allocId(),
                    date: ceDate,
                    tankId: tid,
                    type: 'OUT',
                    volume: fl,
                    batch: bStrFl,
                    targetDegree: outDegFl,
                    extractedLayers: extFl,
                    notes: `น้ำสุราตกพื้น (Floor Loss)${sap ? ' • SAP: ' + sap : ''}`,
                    relatedGroup: allocGroup(),
                    feSource: 'frontend',
                    feKind: 'FLOOR_LOSS',
                    feMeta: { sapOrder: sap }
                });
            }
        };
        emitBottlingOut(p1Id, bot.prep1);
        if (p2Id) emitBottlingOut(p2Id, bot.prep2);

        // Merge back into payload.liquor_transactions
        const finalDayTxs = [...keptSameDayExtras, ...generated];
        payload.liquor_transactions = [...keptOtherTxs, ...finalDayTxs];

        // Persist compact Frontend metadata for THIS edited day + shared Frontend lookup tables
        const feMeta = ensureFrontendMeta(payload);
        const dayCopy = JSON.parse(JSON.stringify(day));
        dayCopy._txSig = computeDayTxSignature(finalDayTxs);
        delete dayCopy._projectedFromIndex;
        feMeta.days[beDateKey] = dayCopy;
        if (appState) {
            if (Array.isArray(appState.molassesSuppliers)) feMeta.molassesSuppliers = appState.molassesSuppliers;
            if (appState.tankLotHistory && typeof appState.tankLotHistory === 'object') feMeta.tankLotHistory = appState.tankLotHistory;
            if (appState.pctLiquorConfig && typeof appState.pctLiquorConfig === 'object') feMeta.pctLiquorConfig = appState.pctLiquorConfig;
            if (appState.tankConfigs && typeof appState.tankConfigs === 'object') feMeta.tankConfigs = appState.tankConfigs;
        }

        payload.initialized = true;
        payload.updatedAt = nowIso;
        return { payload, dayTxSig: dayCopy._txSig, generatedCount: generated.length };
    }

    function commitDeleteDayToPayload(basePayload, beDateKey, opts = {}) {
        const payload = JSON.parse(JSON.stringify(basePayload || {}));
        const normDate = (typeof global.normalizeDateBE === 'function') ? global.normalizeDateBE : beToCe;
        const ceDate = beToCe(normDate(String(beDateKey || '').trim().slice(0, 10)));
        const allTxs = Array.isArray(payload.liquor_transactions) ? payload.liquor_transactions : [];
        const keepNonFeInitial = opts.deleteInitialIn !== true;
        payload.liquor_transactions = allTxs.filter(tx => {
            const rawD = String(tx?.date || '').trim();
            const dPart = rawD.includes('T') ? rawD.slice(0, 10) : rawD.split(' ')[0];
            const txCe = beToCe(normDate(dPart));
            if (txCe !== ceDate) return true;
            if (keepNonFeInitial && String(tx.type || '').toUpperCase() === 'INITIAL_IN' && tx.feSource !== 'frontend') {
                return true;
            }
            return false;
        });
        const feMeta = ensureFrontendMeta(payload);
        delete feMeta.days[beDateKey];
        delete feMeta.days[ceDate];
        if (feMeta.daysMeta && typeof feMeta.daysMeta === 'object') {
            delete feMeta.daysMeta[beDateKey];
            delete feMeta.daysMeta[ceDate];
        }
        if (feMeta.activeDate === beDateKey || feMeta.activeDate === ceDate) {
            const remKeys = Object.keys(feMeta.days).sort();
            feMeta.activeDate = remKeys[remKeys.length - 1] || null;
        }
        payload.updatedAt = new Date().toISOString();
        return payload;
    }

    function commitTankHoldToPayload(basePayload, tankId, held, reason) {
        const payload = JSON.parse(JSON.stringify(basePayload || {}));
        if (!payload.tank_config || typeof payload.tank_config !== 'object') payload.tank_config = {};
        payload.tank_config[tankId] = {
            ...(payload.tank_config[tankId] || { status: 'normal', note: '' }),
            hold: Boolean(held),
            holdReason: held ? String(reason || '') : ''
        };
        const feMeta = ensureFrontendMeta(payload);
        if (!feMeta.holdTanks || typeof feMeta.holdTanks !== 'object') feMeta.holdTanks = {};
        feMeta.holdTanks[tankId] = { held: Boolean(held), reason: held ? String(reason || '') : '' };
        payload.updatedAt = new Date().toISOString();
        return payload;
    }

    function commitTankSpecToPayload(basePayload, tankId, workingVol, spiritType, degree, groupId) {
        const payload = JSON.parse(JSON.stringify(basePayload || {}));
        const tanks = Array.isArray(payload.custom_tanks) ? payload.custom_tanks : [];
        const target = tanks.find(t => t.id === tankId);
        if (target) {
            if (Number(workingVol) > 0) target.cap = Number(workingVol);
            if (groupId) {
                target.type = String(groupId);
            } else if (Number(degree) > 0) {
                target.type = Number(degree) >= 65 ? 'High' : `${Number(degree)}Deg`;
            }
        }
        const feMeta = ensureFrontendMeta(payload);
        if (!feMeta.tankConfigs || typeof feMeta.tankConfigs !== 'object') feMeta.tankConfigs = {};
        const nextSpec = { ...(feMeta.tankConfigs[tankId] || {}) };
        if (Number(workingVol) > 0) nextSpec.workingVol = Number(workingVol);
        if (spiritType) nextSpec.spiritType = spiritType;
        if (Number(degree) > 0) nextSpec.degree = Number(degree);
        feMeta.tankConfigs[tankId] = nextSpec;
        payload.updatedAt = new Date().toISOString();
        return payload;
    }

    function commitOpeningBalancesToPayload(basePayload, newOpeningMap, baselineBeDate, profile) {
        const payload = JSON.parse(JSON.stringify(basePayload || {}));
        const allTxs = Array.isArray(payload.liquor_transactions) ? payload.liquor_transactions : [];
        const normDate = (typeof global.normalizeDateBE === 'function') ? global.normalizeDateBE : beToCe;
        const baseCeDate = beToCe(baselineBeDate);

        // Compute existing opening BEFORE baselineBeDate per tank
        const currentOpening = {};
        allTxs.forEach(tx => {
            if (normDate(tx.date) >= baseCeDate) return;
            const tid = tx.tankId;
            if (!tid) return;
            const v = parseFloat(tx.volume) || 0;
            const tp = String(tx.type || '').toUpperCase();
            if (tp === 'IN' || tp === 'INITIAL_IN' || tp === 'TRANSFER_IN' || tp === 'BLEND_IN') {
                currentOpening[tid] = round4((currentOpening[tid] || 0) + v);
            } else if (tp === 'OUT' || tp === 'TRANSFER_OUT' || tp === 'BLEND_OUT') {
                currentOpening[tid] = Math.max(0, round4((currentOpening[tid] || 0) - v));
            }
        });

        let nextIdVal = nextSequentialIds(allTxs, 1)[0];
        const initDateObj = new Date(baseCeDate + 'T00:00:00Z');
        initDateObj.setUTCDate(initDateObj.getUTCDate() - 1);
        const initCeDate = initDateObj.toISOString().slice(0, 10);
        const grp = Date.now();
        let changed = false;

        Object.entries(newOpeningMap || {}).forEach(([tid, targetVal]) => {
            const wanted = Math.max(0, round4(targetVal));
            const cur = Math.max(0, round4(currentOpening[tid] || 0));
            const delta = round4(wanted - cur);
            if (Math.abs(delta) < 0.01) return;
            changed = true;
            const tMeta = profile?.tankById?.[tid];
            const deg = String(tMeta?.degree || 70);
            if (delta > 0) {
                allTxs.push({
                    id: nextIdVal++,
                    date: initCeDate,
                    tankId: tid,
                    type: 'INITIAL_IN',
                    volume: delta,
                    batch: `INIT-${tid}`,
                    targetDegree: deg,
                    notes: 'ตั้งค่ายอดยกมาเริ่มต้น (Frontend Setup)',
                    relatedGroup: grp,
                    feSource: 'frontend'
                });
            } else {
                allTxs.push({
                    id: nextIdVal++,
                    date: initCeDate,
                    tankId: tid,
                    type: 'OUT',
                    volume: Math.abs(delta),
                    batch: '-',
                    targetDegree: deg,
                    notes: 'ปรับลดยอดยกมาเริ่มต้น (Frontend Setup)',
                    relatedGroup: grp,
                    feSource: 'frontend'
                });
            }
        });

        if (changed) {
            payload.liquor_transactions = allTxs;
            payload.initialized = true;
            payload.updatedAt = new Date().toISOString();
        }
        return { payload, changed };
    }

    function commitFrontendMetaOnlyToPayload(basePayload, appState) {
        const payload = JSON.parse(JSON.stringify(basePayload || {}));
        const feMeta = ensureFrontendMeta(payload);
        if (appState) {
            if (Array.isArray(appState.molassesSuppliers)) feMeta.molassesSuppliers = appState.molassesSuppliers;
            if (appState.tankLotHistory && typeof appState.tankLotHistory === 'object') feMeta.tankLotHistory = appState.tankLotHistory;
            if (appState.pctLiquorConfig && typeof appState.pctLiquorConfig === 'object') feMeta.pctLiquorConfig = appState.pctLiquorConfig;
            if (appState.tankConfigs && typeof appState.tankConfigs === 'object') feMeta.tankConfigs = appState.tankConfigs;
            if (appState.activeDate) feMeta.activeDate = appState.activeDate;
        }
        payload.updatedAt = new Date().toISOString();
        return payload;
    }

    function migrateRenamedTankInFrontendMeta(feMeta, oldId, newId) {
        if (!feMeta || typeof feMeta !== 'object' || !oldId || !newId || oldId === newId) return feMeta;
        const swapKey = (obj) => {
            if (obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, oldId)) {
                obj[newId] = obj[oldId];
                delete obj[oldId];
            }
        };
        swapKey(feMeta.holdTanks);
        swapKey(feMeta.tankConfigs);
        swapKey(feMeta.tankLotHistory);
        swapKey(feMeta.openingBalances);
        if (feMeta.days && typeof feMeta.days === 'object') {
            Object.values(feMeta.days).forEach(d => {
                if (!d || typeof d !== 'object') return;
                if (Array.isArray(d.dispatchesToBottling)) {
                    d.dispatchesToBottling.forEach(r => { if (r && r.tankId === oldId) r.tankId = newId; });
                }
                if (Array.isArray(d.transfers70)) {
                    d.transfers70.forEach(r => {
                        if (!r) return;
                        if (r.fromTankId === oldId) r.fromTankId = newId;
                        if (r.toTankId === oldId) r.toTankId = newId;
                    });
                }
                if (Array.isArray(d.transfers40)) {
                    d.transfers40.forEach(r => {
                        if (!r) return;
                        if (r.fromTankId === oldId) r.fromTankId = newId;
                        if (r.toTankId === oldId) r.toTankId = newId;
                    });
                }
                if (d.distillation) {
                    if (d.distillation.targetTankId === oldId) d.distillation.targetTankId = newId;
                    if (Array.isArray(d.distillation.targetTanks)) {
                        d.distillation.targetTanks.forEach(dt => { if (dt && dt.tankId === oldId) dt.tankId = newId; });
                    }
                }
                if (d.blending) {
                    if (Array.isArray(d.blending.receivingTanks40)) {
                        d.blending.receivingTanks40 = d.blending.receivingTanks40.map(id => id === oldId ? newId : id);
                    }
                    if (Array.isArray(d.blending.sourceTanks70)) {
                        d.blending.sourceTanks70.forEach(s => { if (s && s.tankId === oldId) s.tankId = newId; });
                    }
                    swapKey(d.blending.tankMatDocs);
                    swapKey(d.blending.qcByTank);
                    swapKey(d.blending.batchByTank);
                    if (d.blending.exactLedger) {
                        swapKey(d.blending.exactLedger.source70Out);
                        swapKey(d.blending.exactLedger.receive40In);
                        swapKey(d.blending.exactLedger.perTankBatches);
                    }
                }
                delete d._txSig; // Force clean re-verification against renamed ledger
            });
        }
        return feMeta;
    }

    function cleanupDeletedTankInFrontendMeta(feMeta, deletedId) {
        if (!feMeta || typeof feMeta !== 'object' || !deletedId) return feMeta;
        if (feMeta.holdTanks) delete feMeta.holdTanks[deletedId];
        if (feMeta.tankConfigs) delete feMeta.tankConfigs[deletedId];
        if (feMeta.tankLotHistory) delete feMeta.tankLotHistory[deletedId];
        if (feMeta.openingBalances) delete feMeta.openingBalances[deletedId];
        return feMeta;
    }

    function convertLegacyFrontendBackupToPayload(legacyState, currentPayload) {
        const base = JSON.parse(JSON.stringify(currentPayload || {}));
        base.liquor_transactions = [];
        const profile = buildFactoryProfile(base, []);
        const daysObj = (legacyState && legacyState.days && typeof legacyState.days === 'object') ? legacyState.days : {};
        const sortedDates = Object.keys(daysObj).sort();
        const firstDate = sortedDates[0] || legacyState.activeDate || ceToBe(new Date().toISOString().slice(0, 10));

        // 1) Convert openingBalances into INITIAL_IN baseline
        let working = base;
        if (legacyState.openingBalances && typeof legacyState.openingBalances === 'object') {
            const initRes = commitOpeningBalancesToPayload(working, legacyState.openingBalances, firstDate, profile);
            working = initRes.payload;
        }
        // 2) Apply holdTanks into tank_config
        if (legacyState.holdTanks && typeof legacyState.holdTanks === 'object') {
            Object.entries(legacyState.holdTanks).forEach(([tid, info]) => {
                if (info && info.held) {
                    working = commitTankHoldToPayload(working, tid, true, info.reason || '');
                }
            });
        }
        // 3) Replay each day chronologically into liquor_transactions
        const simAppState = {
            molassesSuppliers: legacyState.molassesSuppliers,
            tankLotHistory: legacyState.tankLotHistory,
            pctLiquorConfig: legacyState.pctLiquorConfig,
            tankConfigs: legacyState.tankConfigs,
            activeDate: legacyState.activeDate || sortedDates[sortedDates.length - 1] || firstDate
        };
        sortedDates.forEach(beKey => {
            const d = daysObj[beKey];
            if (!d || typeof d !== 'object') return;
            const distTargets = Array.isArray(d.distillation?.targetTanks) && d.distillation.targetTanks.length
                ? d.distillation.targetTanks
                : (d.distillation?.targetTankId ? [{ tankId: d.distillation.targetTankId, amount: (Number(d.distillation.d1) || 0) + (Number(d.distillation.d2) || 0) + (Number(d.distillation.d3) || 0) + (Number(d.distillation.d4) || 0) }] : []);
            const bl = d.blending || {};
            const nBatches = Math.max(0, parseInt(bl.batchCount, 10) || 0);
            const avg70 = Number(bl.customVol70 || bl.manualAvg70 || 17040);
            const avg40 = Number(bl.customVol40 || (avg70 * 70 / 40));
            const src70Out = {};
            (bl.sourceTanks70 || []).forEach(s => {
                const cnt = Math.max(0, parseInt(s.batches, 10) || 0);
                if (s.tankId && cnt > 0) src70Out[s.tankId] = round4((src70Out[s.tankId] || 0) + cnt * avg70);
            });
            const tankFlow = {};
            const recList = Array.isArray(bl.receivingTanks40) ? bl.receivingTanks40.filter(Boolean) : [];
            if (recList.length > 0 && nBatches > 0) {
                const perTank = round4((nBatches * avg40) / recList.length);
                recList.forEach(tid => { tankFlow[tid] = { netReceive: perTank }; });
            }
            const res = commitFrontendDayToPayload(working, beKey, d, { source70Out: src70Out, tankFlow, N: nBatches }, distTargets, simAppState, profile);
            working = res.payload;
        });
        const feMeta = ensureFrontendMeta(working);
        feMeta.activeDate = simAppState.activeDate;
        working.initialized = true;
        working.updatedAt = new Date().toISOString();
        return working;
    }

    global.StockMSBridge = {
        ceToBe,
        beToCe,
        isBottlingTankId,
        isBlendingVesselId,
        makeIndexBatchCode,
        computeDayTxSignature,
        buildFactoryProfile,
        hydrateFrontendStateFromPayload,
        commitFrontendDayToPayload,
        commitDeleteDayToPayload,
        commitTankHoldToPayload,
        commitTankSpecToPayload,
        commitOpeningBalancesToPayload,
        commitFrontendMetaOnlyToPayload,
        migrateRenamedTankInFrontendMeta,
        cleanupDeletedTankInFrontendMeta,
        convertLegacyFrontendBackupToPayload
    };
})(typeof window !== 'undefined' ? window : globalThis);
