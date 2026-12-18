// ==UserScript==
// @name         Amazon Logistics - Stage + Route Forcer
// @namespace    http://tampermonkey.net/
// @author       Kevin
// @version      5.27.4
// @description  Route scanning with persistent scan criteria, package-type filtering, sortable/filterable learned Stage locations, corrected live stow progress, masthead visibility controls, native Route Details TBA hyperlinks, TBA QR and associate-photo hover tools, and optional Force Assign tools for Amazon Logistics Stage.
// @updateURL    https://raw.githubusercontent.com/scc-tools-dev/stage-helper/main/SCC_Route_Forcer.user.js
// @downloadURL  https://raw.githubusercontent.com/scc-tools-dev/stage-helper/main/SCC_Route_Forcer.user.js
// @match        https://logistics.amazon.com/*
// @match        https://*.last-mile.amazon.dev/*
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      fclm-portal.amazon.com
// @connect      badgephotos.corp.amazon.com
// @require      https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js
// @run-at       document-end
// ==/UserScript==

(function() {
    'use strict';

    const currentUrl = window.location.href;
    const currentHost = window.location.hostname;

    const STAGE_HOST = 'ui.stagewebsiteus.last-mile.amazon.dev';
    const ROUTE_HOST = 'ui.pvsna.last-mile.amazon.dev';
    const PACKAGE_HOST = 'ui.package-summary-na.last-mile.amazon.dev';

    const RF_MESSAGE_SOURCE = 'amazon-route-forcer-v5.27.4-api';

    const PACKAGE_AGENT_POLL_MS = 100;
    const ROUTE_AGENT_POLL_MS = 100;
    const AGENT_PROGRESS_EVERY = 25;
    const READY_ROUTE_TAB_STAGGER_MS = 400;
    const READY_ROUTE_TAB_TIMEOUT_MS = 6000;
    const READY_ROUTE_TAB_MAX_REFRESHES = 2;

    const API_REQUEST_TIMEOUT_MS = 6000;
    const API_MAX_ATTEMPTS = 4;
    const API_RETRY_BASE_DELAY_MS = 300;
    const API_ROUTE_CONCURRENCY = 3;

    const RF_ZONE_CACHE_KEY = 'sccRouteForcer.zoneCache.v1';
    const RF_ZONE_CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
    const RF_ZONE_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
    const RF_ZONE_HISTORY_PACKAGE_LIMIT = 2;
    const RF_ZONE_BACKGROUND_CONCURRENCY = 2;
    const RF_ZONE_MESSAGE_TIMEOUT_MS = 3000;

    const RF_STAGE_PROGRESS_REFRESH_MS = 20 * 1000;
    const RF_STAGE_PROGRESS_COMPLETE_RECHECK_MS = 2 * 60 * 1000;
    const RF_STAGE_ACTIVE_RECHECK_MS = 30 * 1000;   // Ready routes someone is staging
    const RF_STAGE_PROGRESS_CONCURRENCY = 3;

    // Problem Solve / Missing package badges on Not Ready routes (Type column).
    const RF_ISSUE_MAX_PACKAGES_PER_ROUTE = 45;
    const RF_ISSUE_ROUTE_RECHECK_MS = 2 * 60 * 1000;
    const RF_ISSUE_PACKAGE_CACHE_MS = 3 * 60 * 1000;
    const RF_ISSUE_CONCURRENCY = 2;

    const RF_BANNER_PREF_KEY = 'sccRouteForcer.hideBanner.v1';
    const RF_FORCER_VISIBLE_PREF_KEY = 'sccRouteForcer.showForcer.v1';
    const RF_SCAN_SETTINGS_PREF_KEY = 'sccRouteForcer.scanSettings.v1';

    const RF_ASSOCIATE_PHOTO_HOVER_MS = 2000;
    const RF_ASSOCIATE_PROFILE_TIMEOUT_MS = 12000;
    const RF_ASSOCIATE_PHOTO_CACHE_KEY = 'sccRouteForcer.associatePhotoCache.v1';
    const RF_ASSOCIATE_PHOTO_CACHE_MAX_AGE_MS = 8 * 60 * 60 * 1000;


    // ---- SCC API usage key ------------------------------------------------------------------
    // SCC used to keep this key in sessionStorage as "boson.apiUsageKey". Some stations/builds
    // no longer do, so also look through storage and capture it from SCC's own requests.
    const RF_CAPTURED_KEY = 'rf.capturedApiUsageKey';

    function rfInstallUsageKeySniffer() {
        const code = `(function(){try{if(window.__rfKeySniffer)return;window.__rfKeySniffer=1;var K='${RF_CAPTURED_KEY}';` +
            `function save(v){try{if(v&&typeof v==='string'&&v.length>6)sessionStorage.setItem(K,v);}catch(e){}}` +
            `function fromHeaders(h){try{if(!h)return;if(typeof h.get==='function'){save(h.get('x-api-usage-key'));return;}` +
            `if(Array.isArray(h)){h.forEach(function(p){if(p&&String(p[0]).toLowerCase()==='x-api-usage-key')save(p[1]);});return;}` +
            `Object.keys(h).forEach(function(k){if(k.toLowerCase()==='x-api-usage-key')save(h[k]);});}catch(e){}}` +
            `var o=XMLHttpRequest.prototype.setRequestHeader;XMLHttpRequest.prototype.setRequestHeader=function(n,v){try{if(String(n).toLowerCase()==='x-api-usage-key')save(v);}catch(e){}return o.apply(this,arguments);};` +
            `var f=window.fetch;if(f){window.fetch=function(i,init){try{fromHeaders(init&&init.headers);if(i&&i.headers)fromHeaders(i.headers);}catch(e){}return f.apply(this,arguments);};}` +
            `}catch(e){}})();`;
        try {
            const script = document.createElement('script');
            script.textContent = code;
            (document.head || document.documentElement).appendChild(script);
            script.remove();
        } catch (_) {}
        // Fallback when the page blocks inline scripts.
        try {
            const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : null;
            if (pageWindow && !pageWindow.__rfKeySniffer && typeof pageWindow.eval === 'function') pageWindow.eval(code);
        } catch (_) {}
    }

    function rfFindUsageKey() {
        const found = { key: '', source: '' };
        const tryValue = (value, source) => {
            if (found.key || typeof value !== 'string') return;
            let text = value.trim();
            if (/^".*"$/.test(text)) { try { text = JSON.parse(text); } catch (_) {} }
            if (typeof text === 'string' && text.length > 6 && text.length < 400 && !/[\s{}]/.test(text)) {
                found.key = text;
                found.source = source;
            }
        };
        const deepFind = (obj, source, depth = 0) => {
            if (found.key || !obj || typeof obj !== 'object' || depth > 4) return;
            for (const [k, v] of Object.entries(obj)) {
                if (/usage.?key/i.test(k)) tryValue(v, `${source}.${k}`);
                else if (v && typeof v === 'object') deepFind(v, `${source}.${k}`, depth + 1);
                if (found.key) return;
            }
        };
        const stores = [];
        try { stores.push(['sessionStorage', window.sessionStorage]); } catch (_) {}
        try { stores.push(['localStorage', window.localStorage]); } catch (_) {}
        for (const [storeName, store] of stores) {
            try { tryValue(store.getItem('boson.apiUsageKey') || '', `${storeName} boson.apiUsageKey`); } catch (_) {}
        }
        for (const [storeName, store] of stores) {
            try { tryValue(store.getItem(RF_CAPTURED_KEY) || '', `captured (${storeName})`); } catch (_) {}
        }
        for (const [storeName, store] of stores) {
            try {
                for (let i = 0; i < store.length && !found.key; i += 1) {
                    const name = store.key(i) || '';
                    const value = store.getItem(name) || '';
                    if (/usage.?key/i.test(name)) tryValue(value, `${storeName} ${name}`);
                    else if (/usage.?key/i.test(value) && value.length < 200000) {
                        try { deepFind(JSON.parse(value), `${storeName} ${name}`); } catch (_) {}
                    }
                }
            } catch (_) {}
        }
        return found;
    }

    try { rfInstallUsageKeySniffer(); } catch (_) {}

    function normalizeText(value) {
        return String(value || '').replace(/\s+/g, ' ').trim();
    }

    function inferCurrentStationCode() {
        try {
            const url = new URL(window.location.href);
            const queryStation = normalizeText(url.searchParams.get('stationCode') || '').toUpperCase();
            if (/^[A-Z]{2,5}\d{1,3}$/.test(queryStation)) return queryStation;
        } catch (_) {}

        try {
            const hashParts = decodeURIComponent(window.location.hash || '')
                .split('/')
                .map(part => normalizeText(part).toUpperCase())
                .filter(Boolean);
            const candidate = [...hashParts].reverse().find(part => /^[A-Z]{2,5}\d{1,3}$/.test(part));
            if (candidate) return candidate;
        } catch (_) {}

        try {
            const nodeId = normalizeText(window.sessionStorage.getItem('boson.nodeId') || '').toUpperCase();
            if (/^[A-Z]{2,5}\d{1,3}$/.test(nodeId)) return nodeId;
        } catch (_) {}

        return '';
    }

    function normalizeAssociateLogin(value) {
        let login = normalizeText(value).toLowerCase();
        login = login.replace(/@amazon\.com$/i, '');
        if (!/^[a-z][a-z0-9._-]{1,31}$/.test(login)) return null;
        if (login === 'associate' || login === 'unknown' || login === 'none') return null;
        return login;
    }

    function readAssociatePhotoCache() {
        try {
            const raw = window.sessionStorage.getItem(RF_ASSOCIATE_PHOTO_CACHE_KEY);
            if (!raw) return {};
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch (_) {
            return {};
        }
    }

    function writeAssociatePhotoCache(cache) {
        try {
            window.sessionStorage.setItem(RF_ASSOCIATE_PHOTO_CACHE_KEY, JSON.stringify(cache || {}));
        } catch (_) {}
    }

    const associatePhotoLookupPromises = new Map();
    const associatePhotoBlobPromises = new Map();

    function gmGet(url, responseType = 'text') {
        return new Promise((resolve, reject) => {
            if (typeof GM_xmlhttpRequest !== 'function') {
                reject(new Error('GM_xmlhttpRequest is unavailable.'));
                return;
            }

            GM_xmlhttpRequest({
                method: 'GET',
                url,
                responseType,
                anonymous: false,
                timeout: RF_ASSOCIATE_PROFILE_TIMEOUT_MS,
                onload(response) {
                    if (response.status >= 200 && response.status < 300) {
                        resolve(response);
                    } else {
                        reject(new Error(`HTTP ${response.status} while loading ${url}`));
                    }
                },
                ontimeout() {
                    reject(new Error(`Timed out while loading ${url}`));
                },
                onerror() {
                    reject(new Error(`Request failed while loading ${url}`));
                }
            });
        });
    }

    function extractAssociatePhotoRecord(profileHtml, login) {
        const html = String(profileHtml || '');
        const imgMatch = html.match(/<img\b[^>]*\bsrc=["'](https:\/\/badgephotos\.corp\.amazon\.com\/\?employeeid=\d+)["'][^>]*>/i);
        if (!imgMatch) return null;

        const tag = imgMatch[0];
        const altMatch = tag.match(/\balt=["']([^"']*)["']/i);
        return {
            login,
            photoUrl: imgMatch[1].replace(/&amp;/g, '&'),
            displayName: normalizeText(altMatch ? altMatch[1] : ''),
            cachedAt: Date.now()
        };
    }

    async function lookupAssociatePhoto(login, stationCode) {
        const normalizedLogin = normalizeAssociateLogin(login);
        const station = normalizeText(stationCode || inferCurrentStationCode()).toUpperCase();
        if (!normalizedLogin || !station) throw new Error('Associate login or station code is unavailable.');

        const promiseKey = `${station}|${normalizedLogin}`;
        if (associatePhotoLookupPromises.has(promiseKey)) return associatePhotoLookupPromises.get(promiseKey);

        const promise = (async () => {
            const cache = readAssociatePhotoCache();
            const cached = cache[promiseKey];
            if (
                cached &&
                cached.photoUrl &&
                Date.now() - Number(cached.cachedAt || 0) < RF_ASSOCIATE_PHOTO_CACHE_MAX_AGE_MS
            ) {
                return cached;
            }

            const profileUrl =
                `https://fclm-portal.amazon.com/employee/ppaTimeDetails?warehouseId=${encodeURIComponent(station)}` +
                `&employeeId=${encodeURIComponent(normalizedLogin)}`;
            const response = await gmGet(profileUrl, 'text');
            const html = response.responseText || response.response || '';
            const record = extractAssociatePhotoRecord(html, normalizedLogin);
            if (!record) throw new Error(`No badge photo was found for ${normalizedLogin}.`);

            cache[promiseKey] = record;
            for (const [key, value] of Object.entries(cache)) {
                if (!value || Date.now() - Number(value.cachedAt || 0) > RF_ASSOCIATE_PHOTO_CACHE_MAX_AGE_MS) {
                    delete cache[key];
                }
            }
            writeAssociatePhotoCache(cache);
            return record;
        })().finally(() => {
            associatePhotoLookupPromises.delete(promiseKey);
        });

        associatePhotoLookupPromises.set(promiseKey, promise);
        return promise;
    }

    async function badgePhotoSource(photoUrl) {
        if (!photoUrl) throw new Error('Badge photo URL is unavailable.');
        if (associatePhotoBlobPromises.has(photoUrl)) return associatePhotoBlobPromises.get(photoUrl);

        const promise = (async () => {
            try {
                const response = await gmGet(photoUrl, 'blob');
                if (response.response instanceof Blob) {
                    return URL.createObjectURL(response.response);
                }
            } catch (_) {}
            return photoUrl;
        })();

        associatePhotoBlobPromises.set(photoUrl, promise);
        return promise;
    }

    function resolveStageAssociateHoverTarget(target) {
        if (!(target instanceof Element)) return null;
        const row = target.closest('tr');
        const table = row?.closest('table');
        if (!row || !table) return null;

        const headerRow = table.querySelector('thead tr');
        if (!headerRow) return null;
        const headers = Array.from(headerRow.children).map(cell => normalizeText(cell.textContent).toLowerCase());
        const associateIndex = headers.indexOf('associate');
        if (associateIndex < 0) return null;

        const cells = Array.from(row.children);
        if (cells.length <= associateIndex) return null;
        const associateCell = cells[associateIndex];
        if (!associateCell.contains(target)) return null;

        const anchor = target.closest('a');
        if (!anchor || !associateCell.contains(anchor)) return null;
        const login = normalizeAssociateLogin(anchor.textContent);
        return login ? { element: anchor, login } : null;
    }

    function loginFromEmployeeProfileHref(anchor) {
        if (!(anchor instanceof HTMLAnchorElement)) return null;
        const href = anchor.getAttribute('href') || '';
        if (!/ppaTimeDetails/i.test(href)) return null;
        try {
            const url = new URL(href, window.location.href);
            return normalizeAssociateLogin(url.searchParams.get('employeeId') || anchor.textContent);
        } catch (_) {
            return normalizeAssociateLogin(anchor.textContent);
        }
    }

    function resolveRouteAssociateHoverTarget(target) {
        if (!(target instanceof Element)) return null;

        const anchor = target.closest('a');
        const hrefLogin = loginFromEmployeeProfileHref(anchor);
        if (anchor && hrefLogin) return { element: anchor, login: hrefLogin };

        let node = target.closest('a, p, span, div');
        for (let depth = 0; node && depth < 6; depth += 1, node = node.parentElement) {
            const children = Array.from(node.children || []);
            if (children.length < 2 || children.length > 5) continue;
            const firstText = normalizeText(children[0].textContent).replace(/:$/, '').toLowerCase();
            if (firstText !== 'associate') continue;
            const valueElement = children[1];
            if (!valueElement.contains(target)) continue;
            const login = normalizeAssociateLogin(valueElement.textContent);
            if (login) return { element: valueElement, login };
        }

        return null;
    }

    function installAssociatePhotoHover(resolveHoverTarget, contextLabel) {
        if (typeof resolveHoverTarget !== 'function') return;
        const installKey = `__routeForcerAssociatePhotoHoverInstalled_${contextLabel}`;
        if (window[installKey]) return;
        window[installKey] = true;

        let hoverTimer = null;
        let activeElement = null;
        let activeLogin = '';
        let tooltip = null;
        let requestSequence = 0;

        function removeTooltip() {
            if (tooltip?.parentNode) tooltip.parentNode.removeChild(tooltip);
            tooltip = null;
        }

        function cancelHover() {
            if (hoverTimer) {
                clearTimeout(hoverTimer);
                hoverTimer = null;
            }
            activeElement = null;
            activeLogin = '';
            requestSequence += 1;
            removeTooltip();
        }

        function positionTooltip(box, element) {
            if (!box || !element) return;
            const rect = element.getBoundingClientRect();
            const margin = 12;
            const width = 206;
            const estimatedHeight = 270;

            let left = rect.right + margin;
            let top = rect.top + (rect.height / 2) - (estimatedHeight / 2);
            if (left + width > window.innerWidth - margin) left = rect.left - width - margin;
            if (left < margin) left = margin;
            top = Math.max(margin, Math.min(window.innerHeight - estimatedHeight - margin, top));

            box.style.left = `${Math.round(left)}px`;
            box.style.top = `${Math.round(top)}px`;
        }

        function makeTooltip(element, login) {
            removeTooltip();
            const box = document.createElement('div');
            box.className = 'rf-associate-photo-tooltip';
            Object.assign(box.style, {
                position: 'fixed',
                zIndex: '2147483647',
                width: '180px',
                minHeight: '72px',
                padding: '12px',
                border: '1px solid #879596',
                borderRadius: '8px',
                background: '#fff',
                color: '#111',
                boxShadow: '0 5px 20px rgba(0,0,0,0.28)',
                textAlign: 'center',
                pointerEvents: 'none',
                fontFamily: 'Arial, sans-serif'
            });

            const loading = document.createElement('div');
            loading.className = 'rf-associate-photo-loading';
            loading.textContent = `Loading ${login}…`;
            Object.assign(loading.style, {
                padding: '18px 4px',
                fontSize: '12px',
                color: '#565959'
            });
            box.appendChild(loading);

            document.body.appendChild(box);
            tooltip = box;
            positionTooltip(box, element);
            return box;
        }

        async function showAssociatePhoto(element, login) {
            const sequence = ++requestSequence;
            const box = makeTooltip(element, login);

            try {
                const record = await lookupAssociatePhoto(login, inferCurrentStationCode());
                if (
                    sequence !== requestSequence ||
                    activeElement !== element ||
                    activeLogin !== login ||
                    !document.contains(element) ||
                    tooltip !== box
                ) return;

                const imageSource = await badgePhotoSource(record.photoUrl);
                if (sequence !== requestSequence || tooltip !== box) return;

                box.textContent = '';
                const image = document.createElement('img');
                image.alt = record.displayName || login;
                image.src = imageSource;
                Object.assign(image.style, {
                    display: 'block',
                    width: '180px',
                    maxHeight: '240px',
                    objectFit: 'contain',
                    borderRadius: '4px',
                    background: '#f3f3f3'
                });
                box.appendChild(image);

                const label = document.createElement('div');
                label.textContent = record.displayName ? `${record.displayName} (${login})` : login;
                Object.assign(label.style, {
                    marginTop: '8px',
                    fontSize: '12px',
                    fontWeight: '700',
                    lineHeight: '16px',
                    overflowWrap: 'anywhere'
                });
                box.appendChild(label);
                positionTooltip(box, element);
            } catch (error) {
                if (sequence !== requestSequence || tooltip !== box) return;
                box.textContent = 'Photo unavailable';
                Object.assign(box.style, {
                    minHeight: '0',
                    fontSize: '12px',
                    fontWeight: '600',
                    color: '#565959'
                });
                positionTooltip(box, element);
                rfWarn(`Associate photo lookup failed for ${login}.`, error);
            }
        }

        document.addEventListener('mouseover', event => {
            const resolved = resolveHoverTarget(event.target);
            if (!resolved?.element || !resolved.login) return;
            const { element, login } = resolved;

            if (event.relatedTarget && element.contains(event.relatedTarget)) return;
            if (activeElement === element && activeLogin === login) return;

            cancelHover();
            activeElement = element;
            activeLogin = login;
            hoverTimer = setTimeout(() => {
                hoverTimer = null;
                if (activeElement === element && activeLogin === login && document.contains(element)) {
                    showAssociatePhoto(element, login);
                }
            }, RF_ASSOCIATE_PHOTO_HOVER_MS);
        }, true);

        document.addEventListener('mouseout', event => {
            if (!activeElement) return;
            const resolved = resolveHoverTarget(event.target);
            if (!resolved || resolved.element !== activeElement) return;
            if (event.relatedTarget && activeElement.contains(event.relatedTarget)) return;
            cancelHover();
        }, true);

        window.addEventListener('scroll', () => {
            if (tooltip && activeElement) positionTooltip(tooltip, activeElement);
        }, true);
        window.addEventListener('resize', () => {
            if (tooltip && activeElement) positionTooltip(tooltip, activeElement);
        });

        rfLog(`Associate photo hover enabled on ${contextLabel} (2-second hover).`);
    }

    function routePrefixFromCode(routeCode) {
        const code = normalizeText(routeCode).toUpperCase();
        const match = code.match(/^([A-Z]+)\d+$/);
        return match ? match[1] : null;
    }

    // Number of staging locations in each aisle. When the station layout
    // changes, edit only this table (add a letter / change a count).
    const RF_AISLE_LOCATION_COUNTS = {
        A: 8, B: 8,
        C: 6, D: 6, E: 6, F: 6, G: 6, H: 6, I: 6, J: 6,
        K: 6, L: 6, M: 6, N: 6, O: 6, P: 6, Q: 6, R: 6,
        S: 6, T: 6
    };

    function normalizeSortZone(value) {
        const text = normalizeText(value).toUpperCase();
        const match = text.match(/^([A-Z])\.L0?(\d{1,2})(?:\.[A-Z0-9_-]+)*$/);
        if (!match) return null;

        const aisle = match[1];
        const maximum = RF_AISLE_LOCATION_COUNTS[aisle];
        if (!maximum) return null;
        const locationNumber = Number(match[2]);
        if (!Number.isFinite(locationNumber) || locationNumber < 1 || locationNumber > maximum) return null;

        return `${aisle}.L${String(locationNumber).padStart(2, '0')}`;
    }

    // Fixed staging layout per station, copied from the printed layout sheet.
    // Each aisle lists the route prefixes in location order: index 0 = L01,
    // index 1 = L02, and so on. Used when a location has not been learned yet.
    // To update: change the prefixes on the matching aisle line.
    const RF_STATION_STAGE_LAYOUTS = {
        VOR3: {
            A: ['AR', 'AV', 'AQ', 'AX', 'ZX', 'ZS', 'ZP', 'ZO'],
            B: ['AL', 'AU', 'AO', 'AW', 'ZW', 'ZN', 'ZM', 'ZL'],
            C: ['AM', 'AN', 'ZK', 'ZZ', 'ZT', 'ZR'],
            D: ['AS', 'AT', 'ZU', 'ZY', 'ZV', 'ZQ'],
            E: ['AY', 'AZ', 'BA', 'BB', 'BC', 'BD'],
            F: ['BE', 'BF', 'BG', 'BH', 'BI', 'BJ'],
            G: ['BK', 'BL', 'BM', 'BN', 'BO', 'BP'],
            H: ['BQ', 'BR', 'BS', 'BT', 'BU', 'BV'],
            I: ['BW', 'BX', 'BY', 'BZ', 'CA', 'CB'],
            J: ['CC', 'CD', 'CE', 'CF', 'CG', 'CH'],
            K: ['AE', 'AH', 'AK', 'AD', 'AC', 'AG'],
            L: ['CO', 'CP', 'CQ', 'CR', 'CS', 'CT'],
            M: ['CU', 'CV', 'CW', 'CX', 'CY', 'CZ'],
            N: ['DA', 'DB', 'DC', 'DD', 'DE', 'DF'],
            O: ['DG', 'DH', 'DI', 'DJ', 'DK', 'DL'],
            P: ['DM', 'DN', 'DO', 'DP', 'DQ', 'DR'],
            Q: ['CI', 'CN', 'CM', 'CJ', 'CK', 'AA'],
            R: ['AI', 'AB', 'AF', 'CL', 'AP', 'AJ'],
            S: ['DS', 'DT', 'DU', 'DV', 'DW', 'DX'],
            T: ['DY', 'DZ', 'EA', 'EB', 'EC', 'ED']
        }
    };

    const rfStationLayoutIndex = {};

    function stationLayoutZoneForPrefix(prefix, stationCode) {
        const station = normalizeText(stationCode || inferCurrentStationCode()).toUpperCase();
        const layout = RF_STATION_STAGE_LAYOUTS[station];
        if (!layout || !prefix) return null;
        if (!rfStationLayoutIndex[station]) {
            const index = {};
            for (const [aisle, prefixes] of Object.entries(layout)) {
                prefixes.forEach((routePrefix, position) => {
                    const zone = normalizeSortZone(`${aisle}.L${position + 1}`);
                    const key = normalizeText(routePrefix).toUpperCase();
                    if (zone && key && !index[key]) index[key] = zone;
                });
            }
            rfStationLayoutIndex[station] = index;
        }
        return rfStationLayoutIndex[station][prefix] || null;
    }

    function zoneRecordForRoute(routeCode, cache) {
        const prefix = routePrefixFromCode(routeCode);
        if (!prefix) return null;
        const record = cache && typeof cache === 'object' ? cache[prefix] : null;
        if (record && normalizeSortZone(record.zone)) return record;

        const layoutZone = stationLayoutZoneForPrefix(prefix);
        if (!layoutZone) return null;
        return { zone: layoutZone, updatedAt: 0, evidenceTime: 0, source: 'station-layout', routeId: normalizeText(routeCode).toUpperCase() };
    }

    function routeLabelWithZone(routeCode, cache) {
        const code = normalizeText(routeCode).toUpperCase();
        const record = zoneRecordForRoute(code, cache);
        return record ? `${code} (${record.zone})` : code;
    }

    let rfZoneRequestSequence = 0;
    const rfZonePending = new Map();

    if (currentHost !== 'logistics.amazon.com') {
        window.addEventListener('message', function(event) {
            if (event.origin !== 'https://logistics.amazon.com') return;
            const data = event.data;
            if (!data || data.source !== RF_MESSAGE_SOURCE || data.type !== 'rf-zone-cache-response') return;

            const pending = rfZonePending.get(data.requestId);
            if (!pending) return;
            rfZonePending.delete(data.requestId);
            clearTimeout(pending.timer);
            pending.resolve({
                stationCode: normalizeText(data.stationCode || ''),
                cache: data.cache && typeof data.cache === 'object' ? data.cache : {}
            });
        });
    }

    function requestZoneCacheFromParent(stationCode = '') {
        return new Promise((resolve, reject) => {
            if (!window.parent || window.parent === window) {
                reject(new Error('Zone cache requires the normal SCC parent page.'));
                return;
            }

            const requestId = `rf-zone-${Date.now()}-${++rfZoneRequestSequence}`;
            const timer = setTimeout(() => {
                rfZonePending.delete(requestId);
                reject(new Error('Zone cache request timed out.'));
            }, RF_ZONE_MESSAGE_TIMEOUT_MS);

            rfZonePending.set(requestId, { resolve, reject, timer });
            window.parent.postMessage({
                source: RF_MESSAGE_SOURCE,
                type: 'rf-zone-cache-get',
                requestId,
                stationCode: normalizeText(stationCode || '')
            }, 'https://logistics.amazon.com');
        });
    }

    function publishZoneRecordToParent(stationCode, prefix, record) {
        if (!window.parent || window.parent === window) return;
        const zone = normalizeSortZone(record?.zone);
        const cleanPrefix = normalizeText(prefix).toUpperCase();
        if (!zone || !/^[A-Z]+$/.test(cleanPrefix)) return;

        window.parent.postMessage({
            source: RF_MESSAGE_SOURCE,
            type: 'rf-zone-cache-put',
            stationCode: normalizeText(stationCode || ''),
            prefix: cleanPrefix,
            record: {
                zone,
                updatedAt: Number(record?.updatedAt || Date.now()),
                evidenceTime: Number(record?.evidenceTime || Date.now()),
                sourceTimestamp: Number(record?.sourceTimestamp || 0),
                source: normalizeText(record?.source || 'unknown'),
                routeId: normalizeText(record?.routeId || '').toUpperCase()
            }
        }, 'https://logistics.amazon.com');
    }

    function rfLog(message, data) {
        if (typeof data === 'undefined') {
            console.log(`[RouteForcer] ${message}`);
        } else {
            console.log(`[RouteForcer] ${message}`, data);
        }
    }

    function rfWarn(message, data) {
        if (typeof data === 'undefined') {
            console.warn(`[RouteForcer] ${message}`);
        } else {
            console.warn(`[RouteForcer] ${message}`, data);
        }
    }

    function parseLocalAmazonDate(value) {
        const text = normalizeText(value);
        const match = text.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/);
        if (!match) return null;

        const date = new Date(
            Number(match[1]),
            Number(match[2]) - 1,
            Number(match[3]),
            Number(match[4]),
            Number(match[5]),
            Number(match[6]),
            0
        );

        return Number.isNaN(date.getTime()) ? null : date;
    }

    function findLabeledValue(labelText) {
        const target = labelText.toLowerCase();

        for (const container of document.querySelectorAll('div')) {
            const children = Array.from(container.children);
            if (children.length < 2 || children.length > 4) continue;

            const firstText = normalizeText(children[0].textContent).replace(/:$/, '').toLowerCase();
            if (firstText !== target) continue;

            const valueText = normalizeText(children[1].textContent);
            if (valueText) return valueText;
        }

        return null;
    }

    function tableHeaderMap(table) {
        const rows = Array.from(table.querySelectorAll('tr'));
        if (!rows.length) return null;

        for (const row of rows.slice(0, 3)) {
            const cells = Array.from(row.children);
            if (!cells.length) continue;

            const headers = cells.map(cell => normalizeText(cell.textContent));
            if (!headers.some(Boolean)) continue;

            return {
                row,
                headers,
                indexOf(name) {
                    const target = name.toLowerCase();
                    return headers.findIndex(header => header.toLowerCase() === target);
                }
            };
        }

        return null;
    }

    function sendAgentMessage(payload) {
        try {
            window.parent.postMessage({
                source: RF_MESSAGE_SOURCE,
                ...payload
            }, '*');
        } catch (error) {
            console.error('[RouteForcer] Agent postMessage failed:', error);
        }
    }


    if (currentHost === PACKAGE_HOST && currentUrl.includes('#/detailPage/')) {
        let sent = false;
        let attempts = 0;
        let historyRequested = false;
        let cachedPackageId = null;
        let cachedCurrentStatus = null;
        let scannerAuthorized = false;
        let timer = null;
        let readyPulseTimer = null;

        function getPackageId() {
            const heading = Array.from(document.querySelectorAll('h1, h2, h3'))
                .map(el => normalizeText(el.textContent))
                .find(text => /TBA\d+/i.test(text));

            if (heading) {
                const match = heading.match(/TBA\d+/i);
                if (match) return match[0].toUpperCase();
            }

            const tracking = findLabeledValue('Tracking Id');
            return /^TBA\d+$/i.test(tracking || '') ? tracking.toUpperCase() : null;
        }

        function getShipmentStatus() {
            return findLabeledValue('Status');
        }

        function requestHistoryTab() {
            const historyInput = document.querySelector('input[type="radio"][value="History"]');
            if (!historyInput) return false;

            const label = historyInput.closest('label');
            try {
                if (label) label.click();
                else historyInput.click();
            } catch (_) {}

            try {
                historyInput.dispatchEvent(new Event('input', { bubbles: true }));
                historyInput.dispatchEvent(new Event('change', { bubbles: true }));
            } catch (_) {}

            historyRequested = true;
            return true;
        }

        function inspectHistory() {
            const tables = Array.from(document.querySelectorAll('table'));

            for (const table of tables) {
                const rows = Array.from(table.querySelectorAll('tr'));
                if (!rows.length) continue;

                let headerRow = null;
                let headers = null;
                for (const row of rows.slice(0, 3)) {
                    const candidate = Array.from(row.children).map(cell => normalizeText(cell.textContent));
                    const lower = candidate.map(x => x.toLowerCase());
                    if (lower.includes('date') && lower.includes('current status') && lower.includes('event processed by')) {
                        headerRow = row;
                        headers = candidate;
                        break;
                    }
                }

                if (!headerRow || !headers) continue;

                const lower = headers.map(x => x.toLowerCase());
                const dateIndex = lower.indexOf('date');
                const statusIndex = lower.indexOf('current status');
                const processedByIndex = lower.indexOf('event processed by');

                const events = [];
                for (const row of rows) {
                    if (row === headerRow) continue;
                    const cells = Array.from(row.children);
                    if (cells.length <= Math.max(dateIndex, statusIndex, processedByIndex)) continue;

                    const dateText = normalizeText(cells[dateIndex].textContent);
                    const status = normalizeText(cells[statusIndex].textContent);
                    const processedBy = normalizeText(cells[processedByIndex].textContent);
                    const parsedDate = parseLocalAmazonDate(dateText);

                    if (!dateText && !status && !processedBy) continue;
                    events.push({ dateText, status, processedBy, parsedDate });
                }

                const associateInductions = events
                    .filter(event => event.status.toLowerCase() === 'inducted')
                    .filter(event => /@amazon\.com$/i.test(event.processedBy))
                    .filter(event => event.parsedDate)
                    .sort((a, b) => b.parsedDate.getTime() - a.parsedDate.getTime());

                return {
                    found: true,
                    headers,
                    eventCount: events.length,
                    associateInductions,
                    latestAssociateInduction: associateInductions[0] || null
                };
            }

            return {
                found: false,
                headers: [],
                eventCount: 0,
                associateInductions: [],
                latestAssociateInduction: null
            };
        }

        function stopInspectionTimer() {
            if (timer) {
                clearInterval(timer);
                timer = null;
            }
        }

        function tickPackageInspection() {
            if (!scannerAuthorized || sent) {
                if (sent) stopInspectionTimer();
                return;
            }

            attempts++;

            const livePackageId = getPackageId();
            const liveCurrentStatus = getShipmentStatus();

            if (livePackageId) cachedPackageId = livePackageId;
            if (liveCurrentStatus) cachedCurrentStatus = liveCurrentStatus;

            const packageId = cachedPackageId;
            const currentStatus = cachedCurrentStatus;

            if (attempts === 1 || attempts % AGENT_PROGRESS_EVERY === 0) {
                sendAgentMessage({
                    type: 'package-detail-progress',
                    packageId,
                    attempt: attempts,
                    readyState: document.readyState,
                    bodyTextLength: normalizeText(document.body?.innerText || '').length,
                    currentStatus: currentStatus || null,
                    liveCurrentStatus: liveCurrentStatus || null,
                    historyRequested,
                    totalTables: document.querySelectorAll('table').length
                });
            }

            if (!packageId || !currentStatus) {
                if (attempts >= 300) {
                    sent = true;
                    sendAgentMessage({
                        type: 'package-detail-error',
                        packageId,
                        error: 'Timed out waiting for Package Detail Shipment Info.',
                        diagnostics: {
                            attempts,
                            readyState: document.readyState,
                            bodyTextLength: normalizeText(document.body?.innerText || '').length,
                            currentStatus: currentStatus || null,
                            cachedCurrentStatus: cachedCurrentStatus || null,
                            totalTables: document.querySelectorAll('table').length
                        }
                    });
                    stopInspectionTimer();
                }
                return;
            }

            if (currentStatus.toLowerCase() !== 'inducted') {
                sent = true;
                sendAgentMessage({
                    type: 'package-detail-result',
                    packageId,
                    currentStatus,
                    isInducted: false,
                    latestAssociateInduction: null,
                    historyEventCount: null,
                    historyTableFound: false
                });
                stopInspectionTimer();
                return;
            }

            if (!historyRequested) {
                requestHistoryTab();
                return;
            }

            const history = inspectHistory();
            if (!history.found || history.eventCount === 0) {
                if (attempts >= 300) {
                    sent = true;
                    sendAgentMessage({
                        type: 'package-detail-error',
                        packageId,
                        currentStatus,
                        error: 'Package is INDUCTED, but the History table could not be read.',
                        diagnostics: {
                            attempts,
                            readyState: document.readyState,
                            bodyTextLength: normalizeText(document.body?.innerText || '').length,
                            historyRequested,
                            totalTables: document.querySelectorAll('table').length
                        }
                    });
                    stopInspectionTimer();
                }
                return;
            }

            const latest = history.latestAssociateInduction;
            sent = true;
            sendAgentMessage({
                type: 'package-detail-result',
                packageId,
                currentStatus,
                isInducted: true,
                historyTableFound: true,
                historyEventCount: history.eventCount,
                associateInductionCount: history.associateInductions.length,
                latestAssociateInduction: latest ? {
                    dateText: latest.dateText,
                    processedBy: latest.processedBy,
                    timestamp: latest.parsedDate.getTime()
                } : null
            });
            stopInspectionTimer();
        }

        function startScannerInspection() {
            if (scannerAuthorized || sent) return;
            scannerAuthorized = true;
            if (readyPulseTimer) {
                clearInterval(readyPulseTimer);
                readyPulseTimer = null;
            }
            rfLog('Package Detail scanner authorization received; automated History access enabled for this inspector page.');

            tickPackageInspection();
            if (!sent) timer = setInterval(tickPackageInspection, PACKAGE_AGENT_POLL_MS);
        }

        function onScannerAuthorization(event) {
            if (event.origin !== 'https://logistics.amazon.com') return;
            const data = event.data;
            if (!data || data.source !== RF_MESSAGE_SOURCE || data.type !== 'package-inspector-authorize') return;
            window.removeEventListener('message', onScannerAuthorization);
            startScannerInspection();
        }

        window.addEventListener('message', onScannerAuthorization);

        const announceReady = () => sendAgentMessage({
            type: 'package-inspector-ready',
            packageId: getPackageId()
        });
        announceReady();
        let readyPulses = 1;
        readyPulseTimer = setInterval(() => {
            if (scannerAuthorized || ++readyPulses > 12) {
                clearInterval(readyPulseTimer);
                readyPulseTimer = null;
                return;
            }
            announceReady();
        }, 250);

        return;
    }


    function installRouteTbaNativeMiddleClick() {
        if (window.__routeForcerTbaNativeMiddleClickInstalled) return;
        window.__routeForcerTbaNativeMiddleClickInstalled = true;

        function getCurrentLocalDayRange() {
            const now = new Date();
            const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
            const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
            return {
                startDate: start.getTime(),
                endDate: end.getTime()
            };
        }

        function buildNativePackageUrl(tba) {
            const cleanTba = normalizeText(tba).toUpperCase();
            if (!/^TBA\d+$/.test(cleanTba)) return null;

            const { startDate, endDate } = getCurrentLocalDayRange();
            const packageContext = JSON.stringify({
                type: 'PACKAGE',
                startDate,
                endDate
            });
            const innerPath = `/detailPage/${cleanTba}/${packageContext}`;
            return `https://logistics.amazon.com/station/dashboard/search?shareableLink=${encodeURIComponent(innerPath)}`;
        }

        function markNativeTbaLinks() {
            let updated = 0;

            for (const link of document.querySelectorAll('a')) {
                const tba = normalizeText(link.textContent).toUpperCase();
                if (!/^TBA\d+$/.test(tba)) continue;

                const href = buildNativePackageUrl(tba);
                if (!href) continue;

                // Route Details renders package TBAs as <a> elements with click behavior,
                // but (at least in the current SCC build) without a real href. That is why
                // normal left-click can work while the browser has nothing to follow for a
                // native middle-click. Supplying the real SCC package URL makes the anchor a
                // genuine hyperlink, exactly like the Stage Route ID enhancement. We leave
                // Amazon's existing target, rel, click handler and styling untouched.
                if (link.getAttribute('href') !== href) {
                    link.setAttribute('href', href);
                    updated += 1;
                }

                link.dataset.rfNativeTbaLink = '1';

                // Keep TBA hover visually clean for the existing QR preview. A native
                // browser title tooltip can obscure the QR, so Route Details TBA links
                // intentionally carry no hover text.
                link.removeAttribute('title');
                delete link.dataset.rfNativeTbaOriginalTitle;
            }

            if (updated > 0) {
                rfLog(`Added native hrefs to ${updated} Route Details TBA link(s).`);
            }
        }

        markNativeTbaLinks();
        const observer = new MutationObserver(markNativeTbaLinks);
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            characterData: true
        });

        rfLog('Native Route Details TBA hyperlinks enabled (left-click behavior preserved; middle-click / Ctrl/Cmd-click now browser-native).');
    }


    function installRouteTbaQrHover() {
        if (window.__routeForcerTbaQrInstalled) return;
        window.__routeForcerTbaQrInstalled = true;

        const HOVER_DELAY_MS = 2000;
        const QR_SIZE = 210;

        let hoverTimer = null;
        let activeLink = null;
        let tooltip = null;
        let qrUnavailableWarned = false;

        function exactTbaFromLink(link) {
            if (!link) return null;
            const text = normalizeText(link.textContent).toUpperCase();
            return /^TBA\d+$/.test(text) ? text : null;
        }

        function removeTooltip() {
            if (tooltip && tooltip.parentNode) tooltip.parentNode.removeChild(tooltip);
            tooltip = null;
        }

        function cancelHover() {
            if (hoverTimer) {
                clearTimeout(hoverTimer);
                hoverTimer = null;
            }
            activeLink = null;
            removeTooltip();
        }

        function positionTooltip(box, link) {
            const rect = link.getBoundingClientRect();
            const margin = 12;
            const width = QR_SIZE + 28;
            const height = QR_SIZE + 64;

            let left = rect.right + margin;
            let top = rect.top + (rect.height / 2) - (height / 2);

            if (left + width > window.innerWidth - margin) {
                left = rect.left - width - margin;
            }
            if (left < margin) {
                left = Math.max(margin, Math.min(window.innerWidth - width - margin, rect.left));
            }

            top = Math.max(margin, Math.min(window.innerHeight - height - margin, top));

            box.style.left = `${Math.round(left)}px`;
            box.style.top = `${Math.round(top)}px`;
        }

        function showQr(link, tba) {
            removeTooltip();

            if (typeof QRCode === 'undefined') {
                if (!qrUnavailableWarned) {
                    qrUnavailableWarned = true;
                    rfWarn('TBA hover QR is unavailable because the QRCode library did not load.');
                }
                return;
            }

            const box = document.createElement('div');
            box.id = 'routeForcerTbaQrTooltip';
            Object.assign(box.style, {
                position: 'fixed',
                zIndex: '2147483647',
                background: '#fff',
                color: '#111',
                border: '1px solid #999',
                borderRadius: '10px',
                padding: '13px',
                boxShadow: '0 5px 20px rgba(0,0,0,0.28)',
                textAlign: 'center',
                pointerEvents: 'none',
                fontFamily: 'Arial, sans-serif'
            });

            const qrHost = document.createElement('div');
            qrHost.style.width = `${QR_SIZE}px`;
            qrHost.style.height = `${QR_SIZE}px`;
            qrHost.style.background = '#fff';
            box.appendChild(qrHost);

            const label = document.createElement('div');
            label.textContent = tba;
            Object.assign(label.style, {
                marginTop: '9px',
                fontSize: '14px',
                fontWeight: '700',
                letterSpacing: '0.3px',
                whiteSpace: 'nowrap'
            });
            box.appendChild(label);

            const hint = document.createElement('div');
            hint.textContent = 'Scan QR to enter TBA';
            Object.assign(hint.style, {
                marginTop: '3px',
                fontSize: '11px',
                color: '#666'
            });
            box.appendChild(hint);

            document.body.appendChild(box);
            positionTooltip(box, link);

            try {
                new QRCode(qrHost, {
                    text: tba,
                    width: QR_SIZE,
                    height: QR_SIZE,
                    colorDark: '#000000',
                    colorLight: '#ffffff',
                    correctLevel: QRCode.CorrectLevel.M
                });
                tooltip = box;
                rfLog(`Displayed hover QR for ${tba}.`);
            } catch (error) {
                box.remove();
                rfWarn(`Failed to generate QR for ${tba}.`, error);
            }
        }

        document.addEventListener('mouseover', event => {
            const link = event.target && event.target.closest ? event.target.closest('a') : null;
            const tba = exactTbaFromLink(link);
            if (!link || !tba) return;

            if (event.relatedTarget && link.contains(event.relatedTarget)) return;
            if (activeLink === link) return;

            cancelHover();
            activeLink = link;
            hoverTimer = setTimeout(() => {
                hoverTimer = null;
                if (activeLink === link && document.contains(link)) {
                    showQr(link, tba);
                }
            }, HOVER_DELAY_MS);
        }, true);

        document.addEventListener('mouseout', event => {
            const link = event.target && event.target.closest ? event.target.closest('a') : null;
            if (!link || link !== activeLink) return;
            if (event.relatedTarget && link.contains(event.relatedTarget)) return;
            cancelHover();
        }, true);

        window.addEventListener('scroll', () => {
            if (tooltip && activeLink) positionTooltip(tooltip, activeLink);
        }, true);

        window.addEventListener('resize', () => {
            if (tooltip && activeLink) positionTooltip(tooltip, activeLink);
        });

        rfLog('TBA hover QR enabled on Route Details (2-second hover).');
    }


    if (currentHost === ROUTE_HOST && currentUrl.includes('#/routeDetail/')) {
        installRouteTbaNativeMiddleClick();
        installRouteTbaQrHover();
        installAssociatePhotoHover(resolveRouteAssociateHoverTarget, 'Route Details');
        let sent = false;
        let attempts = 0;
        let timer = null;
        let lastPackageSignature = null;
        let stablePackageTicks = 0;

        function findAllLabeledValues(labelText) {
            const target = labelText.toLowerCase();
            const values = [];

            for (const container of document.querySelectorAll('div')) {
                const children = Array.from(container.children);
                if (children.length < 2 || children.length > 5) continue;

                const firstText = normalizeText(children[0].textContent)
                    .replace(/:$/, '')
                    .toLowerCase();

                if (firstText !== target) continue;

                const valueText = normalizeText(children[1].textContent);
                if (valueText) values.push(valueText);
            }

            return Array.from(new Set(values));
        }

        function getRouteHeading() {
            const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4'))
                .map(el => normalizeText(el.textContent))
                .filter(Boolean);

            return headings.find(text => /^[A-Z0-9]{2,8}$/.test(text)) || null;
        }

        let routePageZoneCache = {};
        let routePageStationCode = '';

        function routeCodeFromHeading(heading) {
            if (!heading) return '';
            const clone = heading.cloneNode(true);
            const injected = clone.querySelector('#rfRouteZoneLabel');
            if (injected) injected.remove();
            return normalizeText(clone.textContent).toUpperCase();
        }

        function getRouteHeadingElement() {
            return Array.from(document.querySelectorAll('h1, h2, h3, h4'))
                .find(el => /^[A-Z0-9]{2,8}$/.test(routeCodeFromHeading(el))) || null;
        }

        function inferRoutePageStationCode() {
            const hashParts = decodeURIComponent(window.location.hash || '')
                .split('/')
                .map(part => normalizeText(part))
                .filter(Boolean);
            const candidate = [...hashParts].reverse().find(part => /^[A-Z]{2,5}\d{1,3}$/.test(part));
            return candidate || '';
        }

        function exactZonesVisibleOnRoutePage() {
            const zones = [];
            for (const table of document.querySelectorAll('table')) {
                const map = tableHeaderMap(table);
                if (!map) continue;
                const locationIndex = map.indexOf('Location');
                if (locationIndex < 0) continue;

                for (const row of table.querySelectorAll('tbody tr')) {
                    const cells = Array.from(row.children);
                    if (cells.length <= locationIndex) continue;
                    const zone = normalizeSortZone(cells[locationIndex].textContent);
                    if (zone) zones.push(zone);
                }
            }

            for (const value of findAllLabeledValues('Staging location')) {
                const zone = normalizeSortZone(value);
                if (zone) zones.push(zone);
            }

            return Array.from(new Set(zones));
        }

        function injectRoutePageZoneLabel() {
            const heading = getRouteHeadingElement();
            if (!heading) return;
            const routeId = routeCodeFromHeading(heading);
            const prefix = routePrefixFromCode(routeId);
            if (!prefix) return;

            const visibleZones = exactZonesVisibleOnRoutePage();
            if (visibleZones.length === 1) {
                const zone = visibleZones[0];
                const existing = routePageZoneCache[prefix];
                const shouldRefresh = !existing || existing.zone !== zone || Date.now() - Number(existing.updatedAt || 0) > 5 * 60 * 1000;
                if (shouldRefresh) {
                    const observedAt = Date.now();
                    routePageZoneCache[prefix] = {
                        zone,
                        updatedAt: observedAt,
                        evidenceTime: observedAt,
                        sourceTimestamp: 0,
                        source: 'route-page',
                        routeId
                    };
                    publishZoneRecordToParent(routePageStationCode, prefix, routePageZoneCache[prefix]);
                }
            }

            const record = zoneRecordForRoute(routeId, routePageZoneCache);
            let label = document.getElementById('rfRouteZoneLabel');
            if (!record) {
                if (label) label.remove();
                return;
            }

            if (!label) {
                label = document.createElement('span');
                label.id = 'rfRouteZoneLabel';
                label.style.cssText = 'margin-left:8px;font-size:0.9em;font-weight:600;color:#5f6b72;white-space:nowrap;vertical-align:baseline;';
                heading.appendChild(label);
            } else if (label.parentElement !== heading) {
                heading.appendChild(label);
            }
            label.textContent = `(${record.zone})`;
        }

        async function hydrateRoutePageZoneCache() {
            routePageStationCode = inferRoutePageStationCode();
            try {
                const response = await requestZoneCacheFromParent(routePageStationCode);
                routePageStationCode = response.stationCode || routePageStationCode;
                routePageZoneCache = response.cache || {};
            } catch (error) {
                rfWarn('Route Details zone cache could not be loaded.', error);
            }
            injectRoutePageZoneLabel();
        }

        setTimeout(hydrateRoutePageZoneCache, 250);
        setInterval(injectRoutePageZoneLabel, 1000);

        function inspectPackageTables() {
            const matchingTables = [];

            for (const table of document.querySelectorAll('table')) {
                const map = tableHeaderMap(table);
                if (!map) continue;

                const itemIndex = map.indexOf('Item ID');
                const stowedIndex = map.indexOf('Stowed');

                if (itemIndex >= 0 && stowedIndex >= 0) {
                    matchingTables.push({ table, itemIndex, stowedIndex, headers: map.headers });
                }
            }

            const packages = new Map();

            for (const info of matchingTables) {
                for (const row of info.table.querySelectorAll('tbody tr')) {
                    const cells = Array.from(row.children);
                    if (cells.length <= Math.max(info.itemIndex, info.stowedIndex)) continue;

                    const itemId = normalizeText(cells[info.itemIndex].textContent).toUpperCase();
                    if (!/^TBA\d+$/i.test(itemId)) continue;

                    const stowedCell = cells[info.stowedIndex];
                    const hasSuccess = !!stowedCell.querySelector('.picked-success');
                    const hasFailure = !!stowedCell.querySelector('.picked-failed');

                    let stowed = null;
                    if (hasSuccess && !hasFailure) stowed = true;
                    else if (hasFailure && !hasSuccess) stowed = false;

                    if (!packages.has(itemId)) {
                        packages.set(itemId, { itemId, stowed });
                    } else if (packages.get(itemId).stowed === null && stowed !== null) {
                        packages.set(itemId, { itemId, stowed });
                    }
                }
            }

            const rows = Array.from(packages.values());
            return {
                matchingTables,
                rows,
                stowedPackages: rows.filter(row => row.stowed === true).map(row => row.itemId),
                notStowedPackages: rows.filter(row => row.stowed === false).map(row => row.itemId),
                unknownPackages: rows.filter(row => row.stowed === null).map(row => row.itemId)
            };
        }

        function sendProgress(routeId, packageInfo) {
            sendAgentMessage({
                type: 'route-detail-progress',
                routeId,
                attempt: attempts,
                readyState: document.readyState,
                bodyTextLength: normalizeText(document.body?.innerText || '').length,
                totalTables: document.querySelectorAll('table').length,
                packageTables: packageInfo.matchingTables.length,
                packageRowsDetected: packageInfo.rows.length,
                notStowedValues: findAllLabeledValues('Not Stowed')
            });
        }

        function tickRouteInspection() {
            if (sent) {
                if (timer) clearInterval(timer);
                return;
            }

            attempts++;

            const routeId = getRouteHeading();
            const packageInfo = inspectPackageTables();
            const notStowedValues = findAllLabeledValues('Not Stowed');

            if (attempts === 1 || attempts % AGENT_PROGRESS_EVERY === 0) {
                rfLog(`Route inspector attempt ${attempts}: route=${routeId || '?'}, packageTables=${packageInfo.matchingTables.length}, packageRows=${packageInfo.rows.length}.`);
                sendProgress(routeId, packageInfo);
            }

            if (!routeId || packageInfo.matchingTables.length === 0) {
                if (attempts >= 240) {
                    sent = true;
                    sendAgentMessage({
                        type: 'route-detail-error',
                        routeId,
                        error: 'Timed out waiting for a readable Route Details package table.',
                        diagnostics: {
                            attempts,
                            readyState: document.readyState,
                            bodyTextLength: normalizeText(document.body?.innerText || '').length,
                            totalTables: document.querySelectorAll('table').length,
                            packageTables: packageInfo.matchingTables.length,
                            packageRowsDetected: packageInfo.rows.length,
                            notStowedValues
                        }
                    });
                    clearInterval(timer);
                }
                return;
            }

            if (packageInfo.rows.length === 0 && attempts < 60) return;

            const packageSignature = [
                packageInfo.rows.length,
                packageInfo.stowedPackages.length,
                packageInfo.notStowedPackages.length,
                packageInfo.unknownPackages.length
            ].join('|');

            if (packageSignature === lastPackageSignature) stablePackageTicks++;
            else {
                lastPackageSignature = packageSignature;
                stablePackageTicks = 1;
            }

            if (packageInfo.rows.length > 0 && stablePackageTicks < 2) return;

            const result = {
                type: 'route-detail-result',
                routeId,
                reportedNotStowedValues: notStowedValues,
                packageTableCount: packageInfo.matchingTables.length,
                totalPackages: packageInfo.rows.length,
                stowedCount: packageInfo.stowedPackages.length,
                notStowedCount: packageInfo.notStowedPackages.length,
                unknownCount: packageInfo.unknownPackages.length,
                stowedPackages: packageInfo.stowedPackages,
                notStowedPackages: packageInfo.notStowedPackages,
                unknownPackages: packageInfo.unknownPackages,
                tableHeaders: packageInfo.matchingTables.map(info => info.headers)
            };

            rfLog(`Route inspector result for ${routeId}.`, result);
            sent = true;
            sendAgentMessage(result);
            if (timer) clearInterval(timer);
        }

        tickRouteInspection();
        if (!sent) timer = setInterval(tickRouteInspection, ROUTE_AGENT_POLL_MS);

        return;
    }


    // ---- After a refresh, always open Stage -------------------------------------------
    if (currentHost === 'logistics.amazon.com' && window.top === window) {
        (function rfOpenStageOnRefresh() {
            const STAGE_PATH = '/station/dashboard/stage';
            const GUARD_KEY = 'rf.stageRedirectAt';
            const isStagePath = path => /\/station\/dashboard\/stage\/?$/i.test(path || '');
            let navType = '';
            try { navType = (performance.getEntriesByType('navigation')[0] || {}).type || ''; } catch (_) {}
            if (navType !== 'reload') return;

            function clickStageLink() {
                const candidates = Array.from(document.querySelectorAll('a, button, [role="link"], [role="menuitem"], li, span, div'))
                    .filter(el => !el.closest('table') && normalizeText(el.textContent) === 'Stage' && el.getBoundingClientRect().width > 0);
                const target = candidates.find(el => el.tagName === 'A') || candidates[candidates.length - 1];
                if (target) { target.click(); return true; }
                return false;
            }

            const startedAt = Date.now();
            let clicked = false;
            const timer = setInterval(() => {
                if (isStagePath(location.pathname) && Date.now() - startedAt > 4000) { clearInterval(timer); return; }
                if (Date.now() - startedAt > 15000) { clearInterval(timer); return; }
                if (isStagePath(location.pathname)) return;      // keep watching a few seconds in case SCC redirects
                if (!clicked && clickStageLink()) { clicked = true; return; }
                // No menu link found: load the Stage address directly (once per 30 s, so it can never loop).
                if (!clicked && Date.now() - startedAt > 3000) {
                    let last = 0;
                    try { last = Number(sessionStorage.getItem(GUARD_KEY) || 0); } catch (_) {}
                    if (Date.now() - last > 30000) {
                        try { sessionStorage.setItem(GUARD_KEY, String(Date.now())); } catch (_) {}
                        clearInterval(timer);
                        location.assign(STAGE_PATH);
                    }
                }
            }, 400);
        })();
    }

    if (currentUrl.includes('logistics.amazon.com')) {
        const STAGE_URL = 'https://logistics.amazon.com/station/dashboard/stage';
        const RF_BANNER_HIDDEN_ATTR = 'data-rf-banner-hidden';

        function getBannerHiddenPreference() {
            try {
                const stored = localStorage.getItem(RF_BANNER_PREF_KEY);
                return stored === null ? true : stored === '1';
            } catch (_) {
                return true;
            }
        }

        function setBannerHiddenPreference(hidden) {
            try {
                localStorage.setItem(RF_BANNER_PREF_KEY, hidden ? '1' : '0');
            } catch (error) {
                rfWarn('Could not persist Hide Banner preference.', error);
            }
        }

        function getForcerVisiblePreference() {
            try {
                const stored = localStorage.getItem(RF_FORCER_VISIBLE_PREF_KEY);
                return stored === null ? true : stored === '1';
            } catch (_) {
                return true;
            }
        }

        function setForcerVisiblePreference(visible) {
            try {
                localStorage.setItem(RF_FORCER_VISIBLE_PREF_KEY, visible ? '1' : '0');
            } catch (error) {
                rfWarn('Could not persist Route Forcer visibility preference.', error);
            }
        }

        function sendForcerState(target, origin, requestId = '') {
            if (!target) return;
            try {
                target.postMessage({
                    source: RF_MESSAGE_SOURCE,
                    type: 'rf-forcer-state',
                    requestId,
                    visible: getForcerVisiblePreference()
                }, origin);
            } catch (error) {
                rfWarn('Could not return Route Forcer visibility state.', error);
            }
        }

        function broadcastForcerState() {
            const visible = getForcerVisiblePreference();
            for (const frame of document.querySelectorAll('iframe')) {
                if (!(frame instanceof HTMLIFrameElement) || !frame.contentWindow) continue;
                let targetOrigin = '';
                try {
                    const src = new URL(frame.src || '', window.location.href);
                    if (src.hostname !== STAGE_HOST) continue;
                    targetOrigin = src.origin;
                } catch (_) {
                    continue;
                }
                try {
                    frame.contentWindow.postMessage({
                        source: RF_MESSAGE_SOURCE,
                        type: 'rf-forcer-state',
                        visible
                    }, targetOrigin);
                } catch (_) {}
            }
        }

        function isVisibleBannerCandidate(element, navRect) {
            if (!(element instanceof HTMLElement)) return false;
            if (element.matches('script,style,link,meta,title,noscript')) return false;
            if (element.hasAttribute(RF_BANNER_HIDDEN_ATTR)) return false;

            const style = window.getComputedStyle(element);
            if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;

            const rect = element.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 2) return false;
            if (rect.bottom > navRect.top + 2) return false;

            const viewportWidth = document.documentElement.clientWidth || window.innerWidth || 0;
            if (viewportWidth && rect.width < viewportWidth * 0.60) return false;

            return true;
        }

        function findVisibleBannersAboveNavigation() {
            const navigation = document.querySelector('.fp-navigation-container');
            if (!navigation) return [];

            const navRect = navigation.getBoundingClientRect();
            const possible = [];
            let branch = navigation;

            while (branch && branch !== document.body && branch !== document.documentElement) {
                let sibling = branch.previousElementSibling;
                while (sibling) {
                    possible.push(sibling);
                    sibling = sibling.previousElementSibling;
                }
                branch = branch.parentElement;
            }

            for (const element of document.querySelectorAll('.is-it-down-stripe, [class*="stripe"], [id$="-stripe"], [role="alert"], [class*="banner"], [id*="banner"]')) {
                possible.push(element);
            }

            const unique = Array.from(new Set(possible));
            const visible = unique.filter(element => isVisibleBannerCandidate(element, navRect));
            return visible.filter(element => !visible.some(other => other !== element && other.contains(element)));
        }

        function hideBannerElement(element) {
            if (!(element instanceof HTMLElement) || element.hasAttribute(RF_BANNER_HIDDEN_ATTR)) return;

            element.setAttribute(RF_BANNER_HIDDEN_ATTR, '1');
            element.dataset.rfBannerPreviousDisplay = element.style.getPropertyValue('display') || '';
            element.dataset.rfBannerPreviousDisplayPriority = element.style.getPropertyPriority('display') || '';
            element.style.setProperty('display', 'none', 'important');
        }

        function restoreBannerElements() {
            for (const element of document.querySelectorAll(`[${RF_BANNER_HIDDEN_ATTR}="1"]`)) {
                if (!(element instanceof HTMLElement)) continue;

                const previousDisplay = element.dataset.rfBannerPreviousDisplay || '';
                const previousPriority = element.dataset.rfBannerPreviousDisplayPriority || '';
                if (previousDisplay) {
                    element.style.setProperty('display', previousDisplay, previousPriority);
                } else {
                    element.style.removeProperty('display');
                }

                delete element.dataset.rfBannerPreviousDisplay;
                delete element.dataset.rfBannerPreviousDisplayPriority;
                element.removeAttribute(RF_BANNER_HIDDEN_ATTR);
            }
        }

        function alignMeridianFrameBelowMasthead() {
            const frame = document.querySelector('.boson-meridian-frame-dimension');
            if (!(frame instanceof HTMLElement)) return;

            let mastheadWrapper = frame.previousElementSibling;
            while (mastheadWrapper && !mastheadWrapper.querySelector?.('nav')) {
                mastheadWrapper = mastheadWrapper.previousElementSibling;
            }
            if (!(mastheadWrapper instanceof HTMLElement)) return;

            const desiredViewportTop = mastheadWrapper.getBoundingClientRect().bottom;
            const frameRect = frame.getBoundingClientRect();
            const computedTop = Number.parseFloat(window.getComputedStyle(frame).top);
            if (!Number.isFinite(desiredViewportTop) || !Number.isFinite(frameRect.top) || !Number.isFinite(computedTop)) return;

            const correction = desiredViewportTop - frameRect.top;
            if (Math.abs(correction) < 0.5) return;
            frame.style.top = `${Math.max(0, computedTop + correction).toFixed(3)}px`;
        }

        function applyBannerPreference() {
            const navigation = document.querySelector('.fp-navigation-container');
            if (!navigation) return false;

            const hidden = getBannerHiddenPreference();
            if (hidden) {
                for (const banner of findVisibleBannersAboveNavigation()) {
                    hideBannerElement(banner);
                }
            } else {
                restoreBannerElements();
            }

            requestAnimationFrame(() => {
                alignMeridianFrameBelowMasthead();
                setTimeout(alignMeridianFrameBelowMasthead, 60);
            });
            return hidden;
        }

        function syncMastheadBannerToggle() {
            const darkModeInput = document.getElementById('dark-mode-button');
            const darkModeLabel = document.getElementById('dark-mode-label');
            if (!(darkModeInput instanceof HTMLInputElement) || !(darkModeLabel instanceof HTMLElement)) return null;

            const actions = darkModeLabel.parentElement;
            if (!(actions instanceof HTMLElement)) return null;

            const darkSwitch = darkModeInput.closest('label.switch');
            if (!(darkSwitch instanceof HTMLElement)) return null;

            let control = document.getElementById('rf-banner-control');
            let bannerInput = document.getElementById('rf-banner-toggle');
            let bannerTrack = document.getElementById('rf-banner-track');
            let bannerKnob = document.getElementById('rf-banner-knob');
            let bannerLabel = document.getElementById('rf-banner-label');

            if (
                !(control instanceof HTMLElement) ||
                !(bannerInput instanceof HTMLInputElement) ||
                !(bannerTrack instanceof HTMLElement) ||
                !(bannerKnob instanceof HTMLElement) ||
                !(bannerLabel instanceof HTMLElement)
            ) {
                document.getElementById('rf-banner-control')?.remove();
                document.getElementById('rf-banner-switch')?.remove();
                document.getElementById('rf-banner-label')?.remove();

                const darkSlider = darkSwitch.querySelector('.slider');
                const darkSwitchStyle = window.getComputedStyle(darkSwitch);
                const darkSliderStyle = darkSlider instanceof HTMLElement ? window.getComputedStyle(darkSlider) : null;
                let darkKnobStyle = null;
                try {
                    if (darkSlider instanceof HTMLElement) darkKnobStyle = window.getComputedStyle(darkSlider, '::before');
                } catch (_) {}

                const switchWidth = Number.parseFloat(darkSwitchStyle.width) || 36;
                const switchHeight = Number.parseFloat(darkSwitchStyle.height) || 18;
                const knobWidth = Number.parseFloat(darkKnobStyle?.width || '') || Math.max(12, switchHeight - 4);
                const knobHeight = Number.parseFloat(darkKnobStyle?.height || '') || knobWidth;
                const knobInset = Math.max(2, (switchHeight - knobHeight) / 2);
                const travel = Math.max(0, switchWidth - knobWidth - (knobInset * 2));
                let offBackground = '#b8bdc3';
                let onBackground = '#00a8e1';
                const knobBackground = darkKnobStyle?.backgroundColor && darkKnobStyle.backgroundColor !== 'rgba(0, 0, 0, 0)'
                    ? darkKnobStyle.backgroundColor
                    : '#ffffff';

                // Sample Amazon's actual Dark Mode toggle in both states without
                // touching the real control. This keeps Banner visually matched
                // while leaving the two switches completely independent.
                try {
                    const probe = darkSwitch.cloneNode(true);
                    if (probe instanceof HTMLElement) {
                        probe.removeAttribute('id');
                        for (const node of probe.querySelectorAll('[id]')) node.removeAttribute('id');
                        probe.style.position = 'fixed';
                        probe.style.left = '-10000px';
                        probe.style.top = '-10000px';
                        probe.style.visibility = 'hidden';
                        probe.style.pointerEvents = 'none';
                        const probeInput = probe.querySelector('input[type="checkbox"]');
                        const probeSlider = probe.querySelector('.slider');
                        if (probeInput instanceof HTMLInputElement && probeSlider instanceof HTMLElement) {
                            probeSlider.style.setProperty('transition', 'none', 'important');
                            document.body.appendChild(probe);

                            probeInput.checked = false;
                            const sampledOff = window.getComputedStyle(probeSlider).backgroundColor;
                            if (sampledOff && sampledOff !== 'rgba(0, 0, 0, 0)' && sampledOff !== 'transparent') {
                                offBackground = sampledOff;
                            }

                            probeInput.checked = true;
                            const sampledOn = window.getComputedStyle(probeSlider).backgroundColor;
                            if (sampledOn && sampledOn !== 'rgba(0, 0, 0, 0)' && sampledOn !== 'transparent') {
                                onBackground = sampledOn;
                            }

                            probe.remove();
                        }
                    }
                } catch (_) {}

                // Amazon's Dark Mode switch uses these exact checked/unchecked
                // track colors. Keep them explicit so CSS transitions or hidden
                // probe behavior cannot accidentally sample #ccc for both states.
                offBackground = '#ccc';
                onBackground = '#2196F3';

                control = document.createElement('span');
                control.id = 'rf-banner-control';
                control.style.display = 'inline-flex';
                control.style.alignItems = 'center';
                control.style.gap = '7px';
                control.style.marginLeft = '14px';
                control.style.whiteSpace = 'nowrap';
                control.style.flex = '0 0 auto';
                control.title = 'Banner suppression: ON hides SCC banners above the main navigation.';

                const bannerSwitch = document.createElement('label');
                bannerSwitch.id = 'rf-banner-switch';
                bannerSwitch.style.position = 'relative';
                bannerSwitch.style.display = 'inline-block';
                bannerSwitch.style.width = `${switchWidth}px`;
                bannerSwitch.style.height = `${switchHeight}px`;
                bannerSwitch.style.margin = '0';
                bannerSwitch.style.padding = '0';
                bannerSwitch.style.flex = `0 0 ${switchWidth}px`;
                bannerSwitch.style.cursor = 'pointer';
                bannerSwitch.style.verticalAlign = 'middle';

                bannerInput = document.createElement('input');
                bannerInput.type = 'checkbox';
                bannerInput.id = 'rf-banner-toggle';
                bannerInput.setAttribute('aria-label', 'Banner');
                bannerInput.style.position = 'absolute';
                bannerInput.style.opacity = '0';
                bannerInput.style.width = '1px';
                bannerInput.style.height = '1px';
                bannerInput.style.margin = '0';
                bannerInput.style.pointerEvents = 'none';

                bannerTrack = document.createElement('span');
                bannerTrack.id = 'rf-banner-track';
                bannerTrack.style.position = 'absolute';
                bannerTrack.style.inset = '0';
                bannerTrack.style.borderRadius = darkSliderStyle?.borderRadius || `${switchHeight}px`;
                bannerTrack.style.backgroundColor = offBackground;
                bannerTrack.style.transition = darkSliderStyle?.transition || 'background-color 0.2s ease';
                bannerTrack.style.boxSizing = 'border-box';
                bannerTrack.style.pointerEvents = 'none';

                bannerKnob = document.createElement('span');
                bannerKnob.id = 'rf-banner-knob';
                bannerKnob.style.position = 'absolute';
                bannerKnob.style.width = `${knobWidth}px`;
                bannerKnob.style.height = `${knobHeight}px`;
                bannerKnob.style.left = `${knobInset}px`;
                bannerKnob.style.top = `${knobInset}px`;
                bannerKnob.style.borderRadius = darkKnobStyle?.borderRadius || '50%';
                bannerKnob.style.backgroundColor = knobBackground;
                bannerKnob.style.boxShadow = darkKnobStyle?.boxShadow && darkKnobStyle.boxShadow !== 'none'
                    ? darkKnobStyle.boxShadow
                    : '0 1px 2px rgba(0,0,0,0.25)';
                bannerKnob.style.transition = darkKnobStyle?.transition || 'transform 0.2s ease';
                bannerKnob.style.pointerEvents = 'none';

                bannerTrack.appendChild(bannerKnob);
                bannerSwitch.appendChild(bannerInput);
                bannerSwitch.appendChild(bannerTrack);

                bannerLabel = document.createElement('span');
                bannerLabel.id = 'rf-banner-label';
                bannerLabel.textContent = 'Banner';
                bannerLabel.style.fontSize = window.getComputedStyle(darkModeLabel).fontSize || '15px';
                bannerLabel.style.whiteSpace = 'nowrap';
                bannerLabel.style.cursor = 'pointer';

                control.appendChild(bannerSwitch);
                control.appendChild(bannerLabel);

                const insertionPoint = darkModeLabel.nextSibling;
                actions.insertBefore(control, insertionPoint);

                control.dataset.rfOffBackground = offBackground;
                control.dataset.rfOnBackground = onBackground;
                control.dataset.rfTravel = String(travel);

                const toggleBanner = () => {
                    bannerInput.checked = !bannerInput.checked;
                    setBannerHiddenPreference(bannerInput.checked);
                    applyBannerPreference();
                    syncMastheadBannerToggle();
                };

                bannerSwitch.addEventListener('click', function(event) {
                    event.preventDefault();
                    event.stopPropagation();
                    toggleBanner();
                });

                bannerLabel.addEventListener('click', function(event) {
                    event.preventDefault();
                    event.stopPropagation();
                    toggleBanner();
                });
            }

            const isHidden = getBannerHiddenPreference();
            bannerInput.checked = isHidden;

            const offBackground = control.dataset.rfOffBackground || '#b8bdc3';
            const onBackground = control.dataset.rfOnBackground || '#00a8e1';
            const travel = Number.parseFloat(control.dataset.rfTravel || '0') || 0;
            bannerTrack.style.backgroundColor = isHidden ? onBackground : offBackground;
            bannerKnob.style.transform = isHidden ? `translateX(${travel}px)` : 'translateX(0)';

            syncMastheadForcerToggle();
            return bannerInput;
        }

        function syncMastheadForcerToggle() {
            const bannerControl = document.getElementById('rf-banner-control');
            const bannerSwitch = document.getElementById('rf-banner-switch');
            const bannerTrack = document.getElementById('rf-banner-track');
            const bannerKnob = document.getElementById('rf-banner-knob');
            const darkModeLabel = document.getElementById('dark-mode-label');
            if (!(bannerControl instanceof HTMLElement) ||
                !(bannerSwitch instanceof HTMLElement) ||
                !(bannerTrack instanceof HTMLElement) ||
                !(bannerKnob instanceof HTMLElement) ||
                !(darkModeLabel instanceof HTMLElement)) return null;

            const actions = bannerControl.parentElement;
            if (!(actions instanceof HTMLElement)) return null;

            let control = document.getElementById('rf-forcer-control');
            let forcerInput = document.getElementById('rf-forcer-toggle');
            let forcerTrack = document.getElementById('rf-forcer-track');
            let forcerKnob = document.getElementById('rf-forcer-knob');
            let forcerLabel = document.getElementById('rf-forcer-label');

            if (!(control instanceof HTMLElement) ||
                !(forcerInput instanceof HTMLInputElement) ||
                !(forcerTrack instanceof HTMLElement) ||
                !(forcerKnob instanceof HTMLElement) ||
                !(forcerLabel instanceof HTMLElement)) {
                document.getElementById('rf-forcer-control')?.remove();

                const switchStyle = window.getComputedStyle(bannerSwitch);
                const knobStyle = window.getComputedStyle(bannerKnob);
                const switchWidth = Number.parseFloat(switchStyle.width) || 30;
                const switchHeight = Number.parseFloat(switchStyle.height) || 14;
                const knobWidth = Number.parseFloat(knobStyle.width) || 8;
                const knobHeight = Number.parseFloat(knobStyle.height) || knobWidth;
                const knobLeft = Number.parseFloat(knobStyle.left) || Math.max(2, (switchHeight - knobHeight) / 2);
                const knobTop = Number.parseFloat(knobStyle.top) || Math.max(2, (switchHeight - knobHeight) / 2);
                const travel = Number.parseFloat(bannerControl.dataset.rfTravel || '') ||
                    Math.max(0, switchWidth - knobWidth - (knobLeft * 2));

                control = document.createElement('span');
                control.id = 'rf-forcer-control';
                control.style.display = 'inline-flex';
                control.style.alignItems = 'center';
                control.style.gap = '7px';
                control.style.marginLeft = '14px';
                control.style.whiteSpace = 'nowrap';
                control.style.flex = '0 0 auto';
                control.title = 'Route Forcer visibility: ON shows the Route Forcer panel; OFF hides it.';

                const forcerSwitch = document.createElement('label');
                forcerSwitch.id = 'rf-forcer-switch';
                forcerSwitch.style.position = 'relative';
                forcerSwitch.style.display = 'inline-block';
                forcerSwitch.style.width = `${switchWidth}px`;
                forcerSwitch.style.height = `${switchHeight}px`;
                forcerSwitch.style.margin = '0';
                forcerSwitch.style.padding = '0';
                forcerSwitch.style.flex = `0 0 ${switchWidth}px`;
                forcerSwitch.style.cursor = 'pointer';
                forcerSwitch.style.verticalAlign = 'middle';

                forcerInput = document.createElement('input');
                forcerInput.type = 'checkbox';
                forcerInput.id = 'rf-forcer-toggle';
                forcerInput.setAttribute('aria-label', 'Forcer');
                forcerInput.style.position = 'absolute';
                forcerInput.style.opacity = '0';
                forcerInput.style.width = '1px';
                forcerInput.style.height = '1px';
                forcerInput.style.margin = '0';
                forcerInput.style.pointerEvents = 'none';

                forcerTrack = document.createElement('span');
                forcerTrack.id = 'rf-forcer-track';
                forcerTrack.style.position = 'absolute';
                forcerTrack.style.inset = '0';
                forcerTrack.style.borderRadius = bannerTrack.style.borderRadius || `${switchHeight}px`;
                forcerTrack.style.backgroundColor = '#ccc';
                forcerTrack.style.transition = bannerTrack.style.transition || 'background-color 0.2s ease';
                forcerTrack.style.boxSizing = 'border-box';
                forcerTrack.style.pointerEvents = 'none';

                forcerKnob = document.createElement('span');
                forcerKnob.id = 'rf-forcer-knob';
                forcerKnob.style.position = 'absolute';
                forcerKnob.style.width = `${knobWidth}px`;
                forcerKnob.style.height = `${knobHeight}px`;
                forcerKnob.style.left = `${knobLeft}px`;
                forcerKnob.style.top = `${knobTop}px`;
                forcerKnob.style.borderRadius = bannerKnob.style.borderRadius || '50%';
                forcerKnob.style.backgroundColor = bannerKnob.style.backgroundColor || '#fff';
                forcerKnob.style.boxShadow = bannerKnob.style.boxShadow || '0 1px 2px rgba(0,0,0,0.25)';
                forcerKnob.style.transition = bannerKnob.style.transition || 'transform 0.2s ease';
                forcerKnob.style.pointerEvents = 'none';

                forcerTrack.appendChild(forcerKnob);
                forcerSwitch.appendChild(forcerInput);
                forcerSwitch.appendChild(forcerTrack);

                forcerLabel = document.createElement('span');
                forcerLabel.id = 'rf-forcer-label';
                forcerLabel.textContent = 'Forcer';
                forcerLabel.style.fontSize = window.getComputedStyle(darkModeLabel).fontSize || '15px';
                forcerLabel.style.whiteSpace = 'nowrap';
                forcerLabel.style.cursor = 'pointer';

                control.appendChild(forcerSwitch);
                control.appendChild(forcerLabel);
                actions.insertBefore(control, bannerControl.nextSibling);
                control.dataset.rfTravel = String(travel);

                const toggleForcer = () => {
                    const nextVisible = !getForcerVisiblePreference();
                    setForcerVisiblePreference(nextVisible);
                    syncMastheadForcerToggle();
                    broadcastForcerState();
                };

                forcerSwitch.addEventListener('click', function(event) {
                    event.preventDefault();
                    event.stopPropagation();
                    toggleForcer();
                });

                forcerLabel.addEventListener('click', function(event) {
                    event.preventDefault();
                    event.stopPropagation();
                    toggleForcer();
                });
            }

            const visible = getForcerVisiblePreference();
            forcerInput.checked = visible;
            const travel = Number.parseFloat(control.dataset.rfTravel || '0') || 0;
            forcerTrack.style.backgroundColor = visible ? '#2196F3' : '#ccc';
            forcerKnob.style.transform = visible ? `translateX(${travel}px)` : 'translateX(0)';
            return forcerInput;
        }

        function sendBannerState(target, origin, requestId = '') {
            if (!target) return;
            try {
                target.postMessage({
                    source: RF_MESSAGE_SOURCE,
                    type: 'rf-banner-state',
                    requestId,
                    hidden: getBannerHiddenPreference()
                }, origin);
            } catch (error) {
                rfWarn('Could not return Hide Banner state.', error);
            }
        }

        window.addEventListener('message', function(event) {
            if (event.origin !== `https://${STAGE_HOST}`) return;
            const data = event.data;
            if (!data || data.source !== RF_MESSAGE_SOURCE) return;

            if (data.type === 'rf-forcer-get') {
                sendForcerState(event.source, event.origin, data.requestId || '');
                return;
            }

            if (data.type !== 'rf-banner-get' && data.type !== 'rf-banner-toggle') return;
            if (data.type === 'rf-banner-toggle') {
                setBannerHiddenPreference(!getBannerHiddenPreference());
                applyBannerPreference();
            }
            sendBannerState(event.source, event.origin, data.requestId || '');
        });

        if (window.location.pathname.startsWith('/station/dashboard/')) {
            setTimeout(() => {
                syncMastheadBannerToggle();
                if (getBannerHiddenPreference()) applyBannerPreference();
                broadcastForcerState();
            }, 0);
            setTimeout(() => {
                syncMastheadBannerToggle();
                if (getBannerHiddenPreference()) applyBannerPreference();
                broadcastForcerState();
            }, 500);
            setTimeout(() => {
                syncMastheadBannerToggle();
                if (getBannerHiddenPreference()) applyBannerPreference();
                broadcastForcerState();
            }, 1500);

            if (window.__rfBannerGuardTimer) clearInterval(window.__rfBannerGuardTimer);
            window.__rfBannerGuardTimer = setInterval(() => {
                syncMastheadBannerToggle();
                if (getBannerHiddenPreference()) applyBannerPreference();
                broadcastForcerState();
            }, 1000);

            window.addEventListener('resize', () => {
                syncMastheadBannerToggle();
                if (getBannerHiddenPreference()) applyBannerPreference();
                broadcastForcerState();
            });
        }

        function loadParentZoneStore() {
            try {
                const parsed = JSON.parse(localStorage.getItem(RF_ZONE_CACHE_KEY) || '{}');
                return parsed && typeof parsed === 'object' ? parsed : {};
            } catch (_) {
                return {};
            }
        }

        function saveParentZoneStore(store) {
            try {
                localStorage.setItem(RF_ZONE_CACHE_KEY, JSON.stringify(store));
            } catch (error) {
                rfWarn('Could not persist Route Forcer zone cache.', error);
            }
        }

        function resolveParentStationCode(requested = '') {
            return normalizeText(requested || sessionStorage.getItem('boson.nodeId') || '').toUpperCase();
        }

        function sanitizeStationZoneCache(cache) {
            const clean = {};
            if (!cache || typeof cache !== 'object') return clean;

            for (const [prefix, record] of Object.entries(cache)) {
                const cleanPrefix = normalizeText(prefix).toUpperCase();
                const zone = normalizeSortZone(record?.zone);
                if (!/^[A-Z]+$/.test(cleanPrefix) || !zone) continue;
                clean[cleanPrefix] = {
                    zone,
                    updatedAt: Number(record?.updatedAt || 0),
                    evidenceTime: Number(record?.evidenceTime || 0),
                    sourceTimestamp: Number(record?.sourceTimestamp || 0),
                    source: normalizeText(record?.source || ''),
                    routeId: normalizeText(record?.routeId || '').toUpperCase()
                };
            }
            return clean;
        }

        window.addEventListener('message', function(event) {
            if (event.origin !== `https://${STAGE_HOST}` && event.origin !== `https://${ROUTE_HOST}`) return;
            const data = event.data;
            if (!data || data.source !== RF_MESSAGE_SOURCE) return;
            if (data.type !== 'rf-zone-cache-get' && data.type !== 'rf-zone-cache-put') return;

            const stationCode = resolveParentStationCode(data.stationCode);
            if (!stationCode) return;

            const store = loadParentZoneStore();
            store[stationCode] = sanitizeStationZoneCache(store[stationCode]);

            if (data.type === 'rf-zone-cache-put') {
                const prefix = normalizeText(data.prefix).toUpperCase();
                const zone = normalizeSortZone(data.record?.zone);
                if (!/^[A-Z]+$/.test(prefix) || !zone) return;

                const incoming = {
                    zone,
                    updatedAt: Number(data.record?.updatedAt || Date.now()),
                    evidenceTime: Number(data.record?.evidenceTime || Date.now()),
                    sourceTimestamp: Number(data.record?.sourceTimestamp || 0),
                    source: normalizeText(data.record?.source || 'unknown'),
                    routeId: normalizeText(data.record?.routeId || '').toUpperCase()
                };

                const existing = store[stationCode][prefix];
                if (!existing || incoming.evidenceTime >= Number(existing.evidenceTime || 0) || incoming.zone === existing.zone) {
                    store[stationCode][prefix] = incoming;
                    saveParentZoneStore(store);
                }
                return;
            }

            try {
                event.source.postMessage({
                    source: RF_MESSAGE_SOURCE,
                    type: 'rf-zone-cache-response',
                    requestId: data.requestId,
                    stationCode,
                    cache: store[stationCode]
                }, event.origin);
            } catch (error) {
                rfWarn('Could not return Route Forcer zone cache.', error);
            }
        });

        window.addEventListener('message', async function(event) {
            if (event.origin !== `https://${STAGE_HOST}`) return;
            const data = event.data;
            if (!data || data.source !== RF_MESSAGE_SOURCE || data.type !== 'rf-api-request') return;

            const requestId = data.requestId;
            const payload = data.payload;
            const replyTarget = event.source;
            if (!requestId || !payload || !replyTarget) return;

            const sendReply = (reply) => {
                try {
                    replyTarget.postMessage({
                        source: RF_MESSAGE_SOURCE,
                        type: 'rf-api-response',
                        requestId,
                        ...reply
                    }, event.origin);
                } catch (error) {
                    rfWarn('API relay could not return a response to Stage.', error);
                }
            };

            const keyInfo = rfFindUsageKey();
            if (!keyInfo.key && typeof data.apiKeyHint === 'string' && data.apiKeyHint.length > 6) {
                keyInfo.key = data.apiKeyHint;
                keyInfo.source = 'captured in Stage frame';
            }
            const apiUsageKey = keyInfo.key;

            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), API_REQUEST_TIMEOUT_MS);

            try {
                const response = await fetch('/station/proxyapigateway/data', {
                    method: 'POST',
                    credentials: 'same-origin',
                    signal: controller.signal,
                    headers: Object.assign({
                        'accept': '*/*',
                        'content-type': 'application/json;charset=UTF-8',
                        'x-requested-with': 'XMLHttpRequest'
                    }, apiUsageKey ? { 'x-api-usage-key': apiUsageKey } : {}),
                    body: JSON.stringify(payload)
                });

                const text = await response.text();
                let parsed = null;
                if (text) {
                    try {
                        parsed = JSON.parse(text);
                    } catch (_) {
                        throw new Error(`SCC API returned non-JSON content (HTTP ${response.status}).`);
                    }
                }

                if (!response.ok) {
                    const detail = parsed && (parsed.message || parsed.error || parsed.errorMessage);
                    const keyNote = apiUsageKey ? '' : ' (no API usage key found yet — SCC may need one more page refresh)';
                    throw new Error((detail || `SCC API HTTP ${response.status}.`) + keyNote);
                }

                sendReply({ ok: true, status: response.status, data: parsed, keySource: keyInfo.source || 'none' });
            } catch (error) {
                const message = error && error.name === 'AbortError'
                    ? `SCC API request exceeded ${Math.round(API_REQUEST_TIMEOUT_MS / 1000)} seconds.`
                    : (error && error.message) || 'SCC API request failed.';
                sendReply({ ok: false, status: 0, error: message });
            } finally {
                clearTimeout(timeout);
            }
        });


        const inspectorParams = new URL(window.location.href).searchParams;
        const routeInspectorMode = inspectorParams.get('rfInspector') === 'route' || inspectorParams.get('rfInspector') === '1';
        const packageInspectorMode = inspectorParams.get('rfPackageInspector') === '1';

        const readyShareableLink = inspectorParams.get('shareableLink') || '';
        const readyRouteTabMode =
            inspectorParams.get('rfReadyRoute') === '1' &&
            window.location.pathname.includes('/station/dashboard/pick') &&
            /\/routeDetail\//i.test(readyShareableLink);

        if (readyRouteTabMode) {
            const parsedRetry = Number(inspectorParams.get('rfReadyRetry') || '0');
            const readyRetry = Number.isFinite(parsedRetry) && parsedRetry >= 0 ? parsedRetry : 0;
            let readyResolved = false;
            let readyWatchdogTimer = null;

            function clearReadyWatchdog() {
                if (readyWatchdogTimer) {
                    clearTimeout(readyWatchdogTimer);
                    readyWatchdogTimer = null;
                }
            }

            window.addEventListener('message', function(event) {
                const data = event.data;
                if (!data || data.source !== RF_MESSAGE_SOURCE) return;

                if (event.origin === `https://${ROUTE_HOST}` && data.type === 'route-detail-result') {
                    readyResolved = true;
                    clearReadyWatchdog();
                    rfLog(`Ready-route tab loaded successfully after ${readyRetry} automatic refresh(es).`);
                    return;
                }

                if (event.origin === `https://${PACKAGE_HOST}` && data.type === 'package-inspector-ready') {
                    readyResolved = true;
                    clearReadyWatchdog();
                    rfLog('Ready-route watchdog disabled after navigation to Package Detail.');
                }
            });

            readyWatchdogTimer = setTimeout(function() {
                if (readyResolved) return;

                if (readyRetry < READY_ROUTE_TAB_MAX_REFRESHES) {
                    const nextRetry = readyRetry + 1;
                    rfWarn(
                        `Ready-route tab still blank/stalled after ${Math.round(READY_ROUTE_TAB_TIMEOUT_MS / 1000)}s; ` +
                        `automatic refresh ${nextRetry}/${READY_ROUTE_TAB_MAX_REFRESHES}.`
                    );

                    try {
                        const retryUrl = new URL(window.location.href);
                        retryUrl.searchParams.set('rfReadyRetry', String(nextRetry));
                        window.location.replace(retryUrl.toString());
                    } catch (error) {
                        rfWarn('Could not automatically refresh the ready-route tab.', error);
                    }
                    return;
                }

                rfWarn(
                    `Ready-route tab remained blank/stalled after ${READY_ROUTE_TAB_MAX_REFRESHES} automatic refresh(es); ` +
                    'leaving the tab open for manual review.'
                );
            }, READY_ROUTE_TAB_TIMEOUT_MS);

            window.addEventListener('beforeunload', clearReadyWatchdog, { once: true });
        }

        if (routeInspectorMode || packageInspectorMode) {
            rfLog('Inspector wrapper active.', window.location.href);

            window.addEventListener('message', function(event) {
                const expectedOrigin = routeInspectorMode
                    ? `https://${ROUTE_HOST}`
                    : `https://${PACKAGE_HOST}`;

                if (event.origin !== expectedOrigin) return;

                const data = event.data;
                if (!data || data.source !== RF_MESSAGE_SOURCE) return;

                if (packageInspectorMode && data.type === 'package-inspector-ready') {
                    try {
                        event.source.postMessage({
                            source: RF_MESSAGE_SOURCE,
                            type: 'package-inspector-authorize'
                        }, event.origin);
                        rfLog('Authorized Package Detail agent for scanner-only History access.');
                    } catch (error) {
                        rfWarn('Could not authorize Package Detail scanner agent.', error);
                    }
                    return;
                }

                const expectedPrefix = routeInspectorMode ? /^route-detail-/ : /^package-detail-/;
                if (!expectedPrefix.test(data.type || '')) return;

                rfLog(`Inspector wrapper relaying ${data.type}.`, data);

                if (window.opener && !window.opener.closed) {
                    window.opener.postMessage(data, '*');
                }

                if (window.parent && window.parent !== window) {
                    window.parent.postMessage(data, '*');
                }
            });
        }

        function addStageLink() {
            const routeStatusElement = document.getElementById('RouteStatus');
            if (!routeStatusElement) return;
            if (document.getElementById('StageCustomNav')) return;

            const routeStatusLi = routeStatusElement.closest('li');
            if (!routeStatusLi) return;

            const newLi = routeStatusLi.cloneNode(true);
            newLi.setAttribute('role', 'treeitem');

            const clonedAnchor = newLi.querySelector('a');
            if (clonedAnchor) {
                clonedAnchor.id = 'StageCustomNav';
                clonedAnchor.href = STAGE_URL;

                const spanText = clonedAnchor.querySelector('span');
                if (spanText) spanText.textContent = 'Stage';
            }

            routeStatusLi.parentNode.insertBefore(newLi, routeStatusLi);

            const stageLink = document.getElementById('StageCustomNav');
            if (stageLink) {
                stageLink.addEventListener('click', function(e) {
                    e.preventDefault();

                    window.history.pushState({ path: STAGE_URL }, '', STAGE_URL);
                    window.dispatchEvent(new PopStateEvent('popstate', {
                        state: { path: STAGE_URL }
                    }));

                    document.querySelectorAll('nav a, [role="treeitem"] a').forEach(function(el) {
                        el.classList.remove('active');
                    });

                    stageLink.classList.add('active');
                });
            }
        }

        setInterval(addStageLink, 1000);
    }


    if (currentHost === STAGE_HOST) {
        installAssociatePhotoHover(resolveStageAssociateHoverTarget, 'Stage');
        let scanInProgress = false;
        let lastQualifyingRoutes = [];
        let stageZoneCache = {};
        let stageZoneCacheLoaded = false;
        let zoneRefreshInProgress = false;
        let stageProgressRefreshInProgress = false;
        let sharedForceInProgress = false;
        let routeForcerVisible = true;
        const stageProgressCache = new Map();
        let rfParentStationCode = '';
        const rfDiag = { typeColumn: '?', apiOk: 0, apiFail: 0, lastError: '', progressRuns: 0, progressRoutes: 0, issueRoutes: 0, lastStep: 'starting' };
        const stagePackageIssueCache = new Map();
        const stagePackageStatusCache = new Map();
        let stagePackageIssueRefreshInProgress = false;
        let refreshRouteForcerZoneDisplay = () => {};
        const zoneLearnInFlight = new Map();
        const packageHistoryDataCache = new Map();

        function applyRouteForcerVisibility() {
            const panel = document.getElementById('routeForcerContainer');
            if (!(panel instanceof HTMLElement)) return;
            panel.style.display = routeForcerVisible ? '' : 'none';
        }

        let rfForcerStateRequestSequence = 0;
        function requestForcerVisibilityFromParent() {
            if (!window.parent || window.parent === window) return;
            const requestId = `rf-forcer-${Date.now()}-${++rfForcerStateRequestSequence}`;
            try {
                window.parent.postMessage({
                    source: RF_MESSAGE_SOURCE,
                    type: 'rf-forcer-get',
                    requestId
                }, 'https://logistics.amazon.com');
            } catch (_) {}
        }

        window.addEventListener('message', function(event) {
            if (event.origin !== 'https://logistics.amazon.com') return;
            const data = event.data;
            if (!data || data.source !== RF_MESSAGE_SOURCE || data.type !== 'rf-forcer-state') return;
            routeForcerVisible = data.visible !== false;
            applyRouteForcerVisibility();
        });

        requestForcerVisibilityFromParent();
        setTimeout(requestForcerVisibilityFromParent, 500);
        setTimeout(requestForcerVisibilityFromParent, 1500);

        function cachedZoneRecord(routeCode) {
            return zoneRecordForRoute(routeCode, stageZoneCache);
        }

        function cachedZone(routeCode) {
            return cachedZoneRecord(routeCode)?.zone || null;
        }

        function upsertStageZoneRecord(routeCode, zoneValue, source, evidenceTime = Date.now()) {
            const routeId = normalizeText(routeCode).toUpperCase();
            const prefix = routePrefixFromCode(routeId);
            const zone = normalizeSortZone(zoneValue);
            if (!prefix || !zone) return null;

            const observedAt = Date.now();
            const record = {
                zone,
                updatedAt: observedAt,
                evidenceTime: observedAt,
                sourceTimestamp: Number(evidenceTime || 0),
                source: normalizeText(source || 'unknown'),
                routeId
            };
            stageZoneCache[prefix] = record;
            publishZoneRecordToParent(getStationCode(), prefix, record);
            injectStageZoneLabels();
            try { refreshRouteForcerZoneDisplay(); } catch (_) {}
            return record;
        }

        async function hydrateStageZoneCache() {
            try {
                const response = await requestZoneCacheFromParent(getStationCode());
                if (response.stationCode) rfParentStationCode = normalizeText(response.stationCode).toUpperCase();
                rfLog(`Stage station code: ${getStationCode() || '(unknown)'}.`);
                stageZoneCache = response.cache || {};
                stageZoneCacheLoaded = true;
                injectStageZoneLabels();
            } catch (error) {
                stageZoneCacheLoaded = true;
                rfWarn('Stage zone cache could not be loaded.', error);
            }
        }

        function findDateElement() {
            for (const el of document.querySelectorAll('p, span, div')) {
                const text = el.textContent?.trim();
                if (text && text.startsWith('Data last updated:') && el.children.length <= 1) {
                    return el;
                }
            }
            return null;
        }

        function findTotalRoutesElement() {
            for (const el of document.querySelectorAll('p, span, div')) {
                const text = el.textContent?.trim();
                if (text === 'Total routes' && el.children.length <= 1) {
                    return el;
                }
            }
            return null;
        }

        function findMetricsContainer(totalRoutesElement) {
            if (!totalRoutesElement) return null;

            let current = totalRoutesElement.parentElement;
            while (current && current !== document.body) {
                const text = current.textContent || '';
                const hasMetrics =
                    text.includes('Total routes') &&
                    text.includes('Not ready') &&
                    text.includes('Ready') &&
                    text.includes('Partially staged') &&
                    text.includes('Staged');

                if (hasMetrics) {
                    const rect = current.getBoundingClientRect();
                    if (rect.width < 800 && current.children.length <= 8) {
                        return current;
                    }
                }

                current = current.parentElement;
            }

            return null;
        }

        function findInsertionPoint() {
            const dateElement = findDateElement();
            const totalRoutesElement = findTotalRoutesElement();

            if (!dateElement || !totalRoutesElement) return null;

            const metricsContainer = findMetricsContainer(totalRoutesElement);
            if (!metricsContainer) return null;

            const dateAncestors = [];
            let node = dateElement.parentElement;

            while (node && node !== document.body) {
                dateAncestors.push(node);
                node = node.parentElement;
            }

            let commonAncestor = null;
            node = metricsContainer.parentElement;

            while (node && node !== document.body) {
                if (dateAncestors.includes(node)) {
                    commonAncestor = node;
                    break;
                }
                node = node.parentElement;
            }

            if (!commonAncestor) return null;

            let metricsBranch = metricsContainer;
            while (metricsBranch.parentElement !== commonAncestor) {
                metricsBranch = metricsBranch.parentElement;
                if (!metricsBranch || metricsBranch === document.body) return null;
            }

            return { commonAncestor, metricsBranch };
        }

        function discoverAllStageRoutesForZones() {
            const routes = [];

            for (const table of document.querySelectorAll('table')) {
                const headerRow = table.querySelector('thead tr');
                if (!headerRow) continue;
                const headers = Array.from(headerRow.children).map(cell => normalizeText(cell.textContent).toLowerCase());
                const routeIndex = headers.indexOf('route id');
                const stageByIndex = headers.indexOf('stage by time');
                if (routeIndex < 0) continue;

                for (const row of table.querySelectorAll('tbody tr')) {
                    const cells = Array.from(row.children);
                    if (cells.length <= routeIndex) continue;
                    const routeCell = cells[routeIndex];
                    const anchor = Array.from(routeCell.querySelectorAll('a'))
                        .find(a => /^[A-Z]+\d+$/i.test(normalizeText(a.textContent)));
                    const routeId = normalizeText(anchor?.textContent || '').toUpperCase();
                    if (!routePrefixFromCode(routeId)) continue;

                    const guidElement = routeCell.querySelector('[data-expand-link]') || row.querySelector('[data-expand-link]');
                    const guid = normalizeText(guidElement?.getAttribute('data-expand-link') || '');
                    if (!guid) continue;

                    routes.push({
                        routeId,
                        guid,
                        stageBy: stageByIndex >= 0 && cells.length > stageByIndex ? normalizeText(cells[stageByIndex].textContent) : ''
                    });
                }
            }

            const deduped = new Map();
            for (const route of routes) {
                const key = `${route.routeId}|${route.guid}`;
                if (!deduped.has(key)) deduped.set(key, route);
            }
            return Array.from(deduped.values());
        }

        function buildNativeStageRouteUrl(routeId, guid, status, stationCode) {
            const cleanRouteId = normalizeText(routeId).toUpperCase();
            const cleanGuid = normalizeText(guid);
            const cleanStatus = normalizeText(status);
            const cleanStation = normalizeText(stationCode).toUpperCase();
            if (!cleanRouteId || !cleanGuid || !cleanStatus || !cleanStation) return null;

            // Amazon's shareableLink stores the route status as an encoded path
            // segment (for example "Not%20Ready"), then encodes the entire inner
            // path again as the outer query-string value.
            const innerPath = [
                '',
                'routeDetail',
                'Stage',
                cleanGuid,
                encodeURIComponent(cleanStatus),
                'NA',
                'NA',
                'NA',
                cleanRouteId,
                cleanStation
            ].join('/');

            return `https://logistics.amazon.com/station/dashboard/pick?shareableLink=${encodeURIComponent(innerPath)}`;
        }

        function injectNativeStageRouteLinks() {
            const stationCode = getStationCode();
            if (!stationCode) return;

            for (const table of document.querySelectorAll('table')) {
                const headerRow = table.querySelector('thead tr');
                if (!headerRow) continue;

                const headers = Array.from(headerRow.children)
                    .map(cell => normalizeText(cell.textContent).toLowerCase());
                const routeIndex = headers.indexOf('route id');
                const statusIndex = headers.indexOf('status');
                if (routeIndex < 0 || statusIndex < 0) continue;

                for (const row of table.querySelectorAll('tbody tr')) {
                    const cells = Array.from(row.children);
                    if (cells.length <= Math.max(routeIndex, statusIndex)) continue;

                    const routeCell = cells[routeIndex];
                    const routeAnchor = Array.from(routeCell.querySelectorAll('a'))
                        .find(a => /^[A-Z]+\d+$/i.test(normalizeText(a.textContent)));
                    if (!routeAnchor) continue;

                    const routeId = normalizeText(routeAnchor.textContent).toUpperCase();
                    const guidElement = routeCell.querySelector('[data-expand-link]') || row.querySelector('[data-expand-link]');
                    const guid = normalizeText(guidElement?.getAttribute('data-expand-link') || '');
                    const status = normalizeText(cells[statusIndex]?.textContent || '');
                    const href = buildNativeStageRouteUrl(routeId, guid, status, stationCode);
                    if (!href) continue;

                    // Keep Amazon's existing click handler and styling. Supplying a
                    // real href is enough for native right-click / middle-click /
                    // Ctrl-click browser behavior without changing normal left-click.
                    if (routeAnchor.getAttribute('href') !== href) {
                        routeAnchor.setAttribute('href', href);
                    }
                    routeAnchor.setAttribute('data-rf-native-route-link', '1');
                }
            }
        }

        let stageLocationFilterText = '';
        let stageLocationSortDirection = null;

        function stageLocationColumnInfo(table) {
            const headerRow = table?.querySelector('thead tr');
            if (!headerRow) return null;

            const headers = Array.from(headerRow.children)
                .map(cell => normalizeText(cell.textContent).toLowerCase());
            const routeIndex = headers.indexOf('route id');
            const locationIndex = headers.indexOf('location');
            if (routeIndex < 0 || locationIndex < 0) return null;

            return { headerRow, routeIndex, locationIndex };
        }

        function stageRouteIdFromRow(row, routeIndex) {
            const cells = Array.from(row?.children || []);
            if (cells.length <= routeIndex) return '';
            const routeCell = cells[routeIndex];
            const anchor = Array.from(routeCell.querySelectorAll('a'))
                .find(a => /^[A-Z]+\d+$/i.test(normalizeText(a.textContent)));
            return normalizeText(anchor?.textContent || '').toUpperCase();
        }

        function stageLocationValueTarget(locationCell) {
            if (!(locationCell instanceof HTMLElement)) return null;

            const existing = locationCell.querySelector('[data-rf-stage-location-value="1"]');
            if (existing) return existing;

            const candidates = [locationCell, ...locationCell.querySelectorAll('p, span, div')]
                .filter(el => el instanceof HTMLElement)
                .filter(el => !el.querySelector('input, button, a'))
                .filter(el => {
                    const text = normalizeText(el.textContent);
                    return text === '...' || Boolean(normalizeSortZone(text));
                })
                .sort((a, b) => {
                    const aChildren = a.children?.length || 0;
                    const bChildren = b.children?.length || 0;
                    if (aChildren !== bChildren) return aChildren - bChildren;
                    return a.querySelectorAll('*').length - b.querySelectorAll('*').length;
                });

            const target = candidates[0] || null;
            if (target) target.setAttribute('data-rf-stage-location-value', '1');
            return target;
        }

        function setStageLocationCell(locationCell, zone) {
            const target = stageLocationValueTarget(locationCell);
            if (!target) return;

            if (!target.hasAttribute('data-rf-stage-location-original-text')) {
                target.setAttribute('data-rf-stage-location-original-text', normalizeText(target.textContent) || '...');
            }

            const normalizedZone = normalizeSortZone(zone);
            const desiredText = normalizedZone || target.getAttribute('data-rf-stage-location-original-text') || '...';
            if (normalizeText(target.textContent) !== desiredText) target.textContent = desiredText;

            if (normalizedZone) {
                target.setAttribute('title', 'Sort location learned by SCC Route Forcer');
                target.setAttribute('data-rf-stage-location-zone', normalizedZone);
            } else {
                target.removeAttribute('title');
                target.removeAttribute('data-rf-stage-location-zone');
            }
        }

        function parseStageLocationFilterQuery(rawFilter) {
            const query = normalizeText(rawFilter).toUpperCase().replace(/\s+/g, '');
            if (!query) return { kind: 'all', query: '' };
            if (query === '...') return { kind: 'unknown', query };

            // A single aisle letter always means the aisle itself. This matters
            // especially for L: every sort location contains the structural ".L",
            // so treating a bare L as ordinary substring text would match every row.
            if (/^[A-Z]$/.test(query) && RF_AISLE_LOCATION_COUNTS[query]) {
                return { kind: 'aisle', query, aisle: query };
            }

            // Aisle + location shorthand. Examples that all mean F.L04:
            // F4, F04, FL4, FL04, F.L4, F.L04.
            // Consequently L4 means aisle L, location 04 -> L.L04.
            let aisleLocation = query.match(/^([A-Z])(?:\.?L)?\.?0*(\d{1,2})$/);
            if (aisleLocation && !RF_AISLE_LOCATION_COUNTS[aisleLocation[1]]) aisleLocation = null;
            if (aisleLocation) {
                return {
                    kind: 'aisle-location',
                    query,
                    aisle: aisleLocation[1],
                    location: Number(aisleLocation[2])
                };
            }

            // Number-only searches match that location number in every aisle.
            // 4 / 04 / .L4 / .L04 all match *.L04.
            const locationOnly = query.match(/^(?:\.L)?0*(\d{1,2})$/);
            if (locationOnly) {
                return {
                    kind: 'location',
                    query,
                    location: Number(locationOnly[1])
                };
            }

            return {
                kind: 'contains',
                query,
                compact: query.replace(/[^A-Z0-9]/g, '')
            };
        }

        function stageLocationFilterMatches(zoneValue, rawFilter) {
            const parsed = parseStageLocationFilterQuery(rawFilter);
            if (parsed.kind === 'all') return true;

            const zone = normalizeSortZone(zoneValue);
            if (!zone) return parsed.kind === 'unknown';
            if (parsed.kind === 'unknown') return false;

            const match = zone.match(/^([A-Z])\.L(\d{2})$/);
            if (!match) {
                return parsed.kind === 'contains' && zone.toUpperCase().includes(parsed.query);
            }

            const aisle = match[1];
            const paddedNumber = match[2];
            const location = Number(paddedNumber);
            const number = String(location);

            if (parsed.kind === 'aisle') {
                return aisle === parsed.aisle;
            }
            if (parsed.kind === 'aisle-location') {
                return aisle === parsed.aisle && location === parsed.location;
            }
            if (parsed.kind === 'location') {
                return location === parsed.location;
            }

            // Preserve flexible partial matching for longer/free-form queries,
            // while the special cases above prevent bare L from matching every row.
            if (zone.includes(parsed.query)) return true;
            if (!parsed.compact) return true;

            const aliases = new Set([
                `${aisle}L${paddedNumber}`,
                `${aisle}L${number}`,
                `${aisle}${paddedNumber}`,
                `${aisle}${number}`,
                paddedNumber,
                number,
                aisle
            ]);

            return Array.from(aliases).some(alias => alias.includes(parsed.compact));
        }

        function stageLocationFilterDebugSummary() {
            const parsed = parseStageLocationFilterQuery(stageLocationFilterText);
            let total = 0;
            let matches = 0;

            for (const table of document.querySelectorAll('table')) {
                const info = stageLocationColumnInfo(table);
                if (!info) continue;
                for (const row of table.querySelectorAll('tbody tr')) {
                    const routeId = stageRouteIdFromRow(row, info.routeIndex);
                    if (!routeId) continue;
                    total += 1;
                    if (stageLocationFilterMatches(cachedZone(routeId), stageLocationFilterText)) matches += 1;
                }
            }

            let interpretation = parsed.kind;
            if (parsed.kind === 'aisle') interpretation = `aisle ${parsed.aisle}`;
            if (parsed.kind === 'aisle-location') interpretation = `${parsed.aisle}.L${String(parsed.location).padStart(2, '0')}`;
            if (parsed.kind === 'location') interpretation = `any aisle, .L${String(parsed.location).padStart(2, '0')}`;

            console.info(
                `[SCC Route Forcer][Location Filter] input="${stageLocationFilterText}" -> ${interpretation}; matches ${matches}/${total} route row(s)`
            );
        }

        function stageLocationSortParts(zoneValue) {
            const zone = normalizeSortZone(zoneValue);
            if (!zone) return null;
            const match = zone.match(/^([A-Z])\.L(\d{2})$/);
            if (!match) return null;
            return {
                aisle: match[1].charCodeAt(0),
                location: Number(match[2])
            };
        }

        function locationFilterInputForTable(table, locationIndex) {
            for (const row of table.querySelectorAll('tbody tr')) {
                const cells = Array.from(row.children);
                if (cells.length <= locationIndex) continue;
                const input = cells[locationIndex].querySelector('input[type="text"], input:not([type])');
                if (input instanceof HTMLInputElement) return input;
            }
            return null;
        }

        function syncStageLocationFilterInputs(sourceInput = null) {
            for (const table of document.querySelectorAll('table')) {
                const info = stageLocationColumnInfo(table);
                if (!info) continue;
                const input = locationFilterInputForTable(table, info.locationIndex);
                if (!input || input === sourceInput) continue;
                if (input.value !== stageLocationFilterText) input.value = stageLocationFilterText;
            }
        }

        function applyStageLocationFilterAndSort() {
            for (const table of document.querySelectorAll('table')) {
                const info = stageLocationColumnInfo(table);
                if (!info) continue;

                const dataRows = [];
                let originalOrder = 0;
                for (const row of table.querySelectorAll('tbody tr')) {
                    const routeId = stageRouteIdFromRow(row, info.routeIndex);
                    if (!routeId) continue;

                    const cells = Array.from(row.children);
                    if (cells.length <= info.locationIndex) continue;
                    const zone = cachedZone(routeId);
                    const matches = stageLocationFilterMatches(zone, stageLocationFilterText);

                    if (!matches) {
                        if (row.getAttribute('data-rf-location-filter-hidden') !== '1') {
                            row.setAttribute('data-rf-location-filter-hidden', '1');
                            row.setAttribute('data-rf-location-previous-display', row.style.display || '');
                        }
                        row.style.setProperty('display', 'none', 'important');
                    } else if (row.getAttribute('data-rf-location-filter-hidden') === '1') {
                        const previousDisplay = row.getAttribute('data-rf-location-previous-display') || '';
                        row.style.removeProperty('display');
                        if (previousDisplay) row.style.display = previousDisplay;
                        row.removeAttribute('data-rf-location-filter-hidden');
                        row.removeAttribute('data-rf-location-previous-display');
                    }

                    dataRows.push({ row, routeId, zone, originalOrder: originalOrder++ });
                }

                const locationHeaderCell = info.headerRow.children[info.locationIndex];
                if (locationHeaderCell) {
                    if (stageLocationSortDirection === 'asc') locationHeaderCell.setAttribute('aria-sort', 'ascending');
                    else if (stageLocationSortDirection === 'desc') locationHeaderCell.setAttribute('aria-sort', 'descending');
                    else locationHeaderCell.removeAttribute('aria-sort');
                }

                if (!stageLocationSortDirection || dataRows.length < 2) continue;

                const direction = stageLocationSortDirection === 'desc' ? -1 : 1;
                dataRows.sort((a, b) => {
                    const aParts = stageLocationSortParts(a.zone);
                    const bParts = stageLocationSortParts(b.zone);

                    // Unknown/unlearned locations always stay after known locations.
                    if (!aParts && !bParts) return a.originalOrder - b.originalOrder;
                    if (!aParts) return 1;
                    if (!bParts) return -1;

                    if (aParts.aisle !== bParts.aisle) return (aParts.aisle - bParts.aisle) * direction;
                    if (aParts.location !== bParts.location) return (aParts.location - bParts.location) * direction;
                    return a.originalOrder - b.originalOrder;
                });

                const tbody = dataRows[0]?.row?.parentElement;
                if (!tbody) continue;
                for (const item of dataRows) tbody.appendChild(item.row);
            }
        }

        function bindStageLocationControls() {
            for (const table of document.querySelectorAll('table')) {
                const info = stageLocationColumnInfo(table);
                if (!info) continue;

                const input = locationFilterInputForTable(table, info.locationIndex);
                if (input) {
                    if (!stageLocationFilterText && input.value) stageLocationFilterText = input.value;
                    if (input.value !== stageLocationFilterText && document.activeElement !== input) {
                        input.value = stageLocationFilterText;
                    }

                    if (input.getAttribute('data-rf-location-filter-bound') !== '1') {
                        input.setAttribute('data-rf-location-filter-bound', '1');
                        input.setAttribute('title', 'Filter learned sort locations. Examples: F4, F.L04, L4, L04.');
                        input.addEventListener('input', event => {
                            stageLocationFilterText = input.value || '';
                            syncStageLocationFilterInputs(input);
                            applyStageLocationFilterAndSort();
                            stageLocationFilterDebugSummary();
                            // Amazon still believes this column contains "...". Keep its
                            // native filter from hiding rows based on that stale value.
                            event.stopPropagation();
                        }, true);
                        input.addEventListener('change', event => {
                            stageLocationFilterText = input.value || '';
                            syncStageLocationFilterInputs(input);
                            applyStageLocationFilterAndSort();
                            event.stopPropagation();
                        }, true);
                    }
                }

                const headerCell = info.headerRow.children[info.locationIndex];
                const headerButton = headerCell?.querySelector('button');
                if (headerButton && headerButton.getAttribute('data-rf-location-sort-bound') !== '1') {
                    headerButton.setAttribute('data-rf-location-sort-bound', '1');
                    headerButton.setAttribute('title', 'Sort by learned sort location');
                    headerButton.addEventListener('click', event => {
                        event.preventDefault();
                        event.stopPropagation();
                        stageLocationSortDirection = stageLocationSortDirection === 'asc' ? 'desc' : 'asc';
                        applyStageLocationFilterAndSort();
                    }, true);
                }
            }
        }

        function injectStageZoneLabels() {
            for (const table of document.querySelectorAll('table')) {
                const info = stageLocationColumnInfo(table);
                if (!info) continue;

                for (const row of table.querySelectorAll('tbody tr')) {
                    const cells = Array.from(row.children);
                    if (cells.length <= Math.max(info.routeIndex, info.locationIndex)) continue;

                    const routeCell = cells[info.routeIndex];
                    // v5.22.3 keeps the learned location out of Route ID and in the
                    // table's existing Location column.
                    routeCell.querySelectorAll('.rf-route-zone-label').forEach(label => label.remove());

                    const routeId = stageRouteIdFromRow(row, info.routeIndex);
                    if (!routeId) continue;
                    const record = cachedZoneRecord(routeId);
                    setStageLocationCell(cells[info.locationIndex], record?.zone || null);
                }
            }

            bindStageLocationControls();
            syncStageLocationFilterInputs();
            applyStageLocationFilterAndSort();
        }

        function stageProgressTextTarget(progressCell) {
            if (!progressCell) return null;
            const candidates = [progressCell, ...progressCell.querySelectorAll('*')];
            const matches = candidates.filter(el => /^\s*\d+\s*\/\s*\d+\s*$/.test(normalizeText(el.textContent)));
            if (!matches.length) return null;
            return matches.sort((a, b) => {
                const aChildren = a.children ? a.children.length : 0;
                const bChildren = b.children ? b.children.length : 0;
                if (aChildren !== bChildren) return aChildren - bChildren;
                return b.querySelectorAll('*').length - a.querySelectorAll('*').length;
            })[0];
        }

        function progressTotalFromCell(progressCell) {
            const match = normalizeText(progressCell?.textContent).match(/(\d+)\s*\/\s*(\d+)/);
            return match ? Number(match[2]) : null;
        }

        function discoverStageProgressRows() {
            const rows = [];
            for (const table of document.querySelectorAll('table')) {
                const headerRow = table.querySelector('thead tr');
                if (!headerRow) continue;
                const headers = Array.from(headerRow.children).map(cell => normalizeText(cell.textContent).toLowerCase());
                const routeIndex = headers.indexOf('route id');
                const statusIndex = headers.indexOf('status');
                const progressIndex = headers.indexOf('progress');
                if (routeIndex < 0 || progressIndex < 0) continue;

                for (const row of table.querySelectorAll('tbody tr')) {
                    const cells = Array.from(row.children);
                    if (cells.length <= Math.max(routeIndex, progressIndex, statusIndex)) continue;
                    const routeCell = cells[routeIndex];
                    const anchor = Array.from(routeCell.querySelectorAll('a'))
                        .find(a => /^[A-Z]+\d+$/i.test(normalizeText(a.textContent)));
                    const routeId = normalizeText(anchor?.textContent || '').toUpperCase();
                    if (!routeId) continue;

                    const guidElement = routeCell.querySelector('[data-expand-link]') || row.querySelector('[data-expand-link]');
                    const guid = normalizeText(guidElement?.getAttribute('data-expand-link') || '');
                    if (!guid) continue;

                    const progressCell = cells[progressIndex];
                    const total = progressTotalFromCell(progressCell);
                    const status = statusIndex >= 0 && cells.length > statusIndex
                        ? normalizeText(cells[statusIndex].textContent)
                        : '';
                    const rect = row.getBoundingClientRect();

                    rows.push({
                        routeId,
                        guid,
                        status,
                        progressCell,
                        displayedTotal: Number.isFinite(total) ? total : null,
                        visible: rect.width > 0 && rect.height > 0
                    });
                }
            }
            return rows;
        }

        function applyStageProgressDisplay() {
            for (const row of discoverStageProgressRows()) {
                const key = `${row.routeId}|${row.guid}`;
                const record = stageProgressCache.get(key);
                let completed = record?.completed;
                let total = record?.total;

                const status = normalizeText(row.status).toLowerCase();
                const statusImpliesStowComplete = status === 'ready' || status === 'partially staged' || status === 'staged';
                if ((!Number.isFinite(completed) || !Number.isFinite(total)) && statusImpliesStowComplete && Number.isFinite(row.displayedTotal)) {
                    completed = row.displayedTotal;
                    total = row.displayedTotal;
                }

                if (!Number.isFinite(completed) || !Number.isFinite(total) || total < 0) continue;
                const target = stageProgressTextTarget(row.progressCell) || row.progressCell;
                const text = `${Math.max(0, Math.min(completed, total))}/${total}`;
                if (normalizeText(target.textContent) !== text) target.textContent = text;
                target.setAttribute('data-rf-live-stow-progress', '1');
                target.title = 'Live stow progress calculated from package container states by SCC Route Forcer';
            }
            try { applyStagePackageIssueDisplay(); } catch (_) {}
            try { applyReadyStatusColor(); } catch (_) {}
        }

        // ---- Colours: status dots, summary numbers, associate names -------------------------
        const RF_READY_BLUE = '#6aa9f0';      // light blue dot for Ready
        const RF_NOT_READY_RED = '#f08a8a';   // light red dot for Not Ready
        const RF_READY_GREEN = '#0b7a0b';
        const RF_ASSOCIATE_BLUE = '#5f6368';   // soft black for associate names

        function rfParseRgb(colorText) {
            const match = String(colorText || '').match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/i);
            if (!match) return null;
            return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: match[4] === undefined ? 1 : Number(match[4]) };
        }

        function rfIsOrange(colorText) {
            const c = rfParseRgb(colorText);
            return Boolean(c && c.a > 0.2 && c.r >= 190 && c.g >= 90 && c.g <= 210 && c.b <= 120 && c.r - c.b >= 110);
        }

        function rfIsGrey(colorText) {
            const c = rfParseRgb(colorText);
            if (!c || c.a <= 0.2) return false;
            const max = Math.max(c.r, c.g, c.b);
            const min = Math.min(c.r, c.g, c.b);
            return max - min <= 24 && max >= 95 && max <= 215;
        }

        function ensureStatusColorStyle() {
            if (document.getElementById('rf-status-color-style')) return;
            const style = document.createElement('style');
            style.id = 'rf-status-color-style';
            style.textContent = `
                .rf-dot-blue-before::before { background-color: ${RF_READY_BLUE} !important; border-color: ${RF_READY_BLUE} !important; }
                .rf-dot-blue-after::after { background-color: ${RF_READY_BLUE} !important; border-color: ${RF_READY_BLUE} !important; }
                .rf-dot-red-before::before { background-color: ${RF_NOT_READY_RED} !important; border-color: ${RF_NOT_READY_RED} !important; }
                .rf-dot-red-after::after { background-color: ${RF_NOT_READY_RED} !important; border-color: ${RF_NOT_READY_RED} !important; }
            `;
            (document.head || document.documentElement).appendChild(style);
        }

        function rfRestoreDotColor(element) {
            for (const prop of ['backgroundColor', 'borderColor', 'fill', 'stroke']) {
                const attr = `data-rf-orig-${prop}`;
                if (element.hasAttribute(attr)) {
                    element.style[prop] = element.getAttribute(attr);
                    element.removeAttribute(attr);
                }
            }
            element.classList.remove('rf-dot-blue-before', 'rf-dot-blue-after', 'rf-dot-red-before', 'rf-dot-red-after');
            element.removeAttribute('data-rf-dot');
        }

        function rfIsSmallDot(element) {
            if (normalizeText(element.textContent)) return false;
            const rect = element.getBoundingClientRect();
            return rect.width > 0 && rect.width <= 18 && rect.height <= 18;
        }

        function recolorStatusCell(cell, mode) {
            // mode: 'blue' (Ready: orange -> blue) or 'red' (Not Ready: grey -> red)
            const matches = mode === 'blue' ? rfIsOrange : rfIsGrey;
            const color = mode === 'blue' ? RF_READY_BLUE : RF_NOT_READY_RED;
            for (const element of cell.querySelectorAll('[data-rf-dot]')) {
                if (element.getAttribute('data-rf-dot') !== mode) rfRestoreDotColor(element);
            }
            for (const element of [cell, ...cell.querySelectorAll('*')]) {
                if (element.getAttribute('data-rf-dot') === mode) continue;
                const computed = window.getComputedStyle(element);
                let changed = false;
                // Grey is common (borders, text), so for Not Ready only touch small text-less dots.
                const allowElement = mode === 'blue' || rfIsSmallDot(element);
                if (allowElement) {
                    for (const [prop, cssProp] of [['backgroundColor', 'background-color'], ['borderColor', 'border-top-color'], ['fill', 'fill'], ['stroke', 'stroke']]) {
                        if (mode === 'red' && prop === 'borderColor' && !rfIsSmallDot(element)) continue;
                        if (!matches(computed.getPropertyValue(cssProp))) continue;
                        element.setAttribute(`data-rf-orig-${prop}`, element.style[prop] || '');
                        element.style[prop] = color;
                        changed = true;
                    }
                }
                for (const pseudo of ['before', 'after']) {
                    const pseudoStyle = window.getComputedStyle(element, `::${pseudo}`);
                    if (!pseudoStyle || pseudoStyle.content === 'none') continue;
                    const width = Number.parseFloat(pseudoStyle.width) || 0;
                    if (mode === 'red' && (width <= 0 || width > 18)) continue;
                    if (matches(pseudoStyle.backgroundColor) || matches(pseudoStyle.borderTopColor)) {
                        element.classList.add(`rf-dot-${mode}-${pseudo}`);
                        changed = true;
                    }
                }
                if (changed) element.setAttribute('data-rf-dot', mode);
            }
        }

        function colorSummaryNumbers() {
            const targets = { 'not ready': RF_NOT_READY_RED, 'ready': RF_READY_GREEN };
            for (const label of document.querySelectorAll('body *')) {
                const rawText = label.textContent || '';
                if (rawText.length > 30) continue;
                if (label.closest('table') || label.closest('#routeForcerContainer')) continue;
                const key = normalizeText(label.textContent).toLowerCase();
                const color = targets[key];
                if (!color) continue;
                // smallest element holding exactly the label text
                if (Array.from(label.children).some(child => normalizeText(child.textContent).toLowerCase() === key)) continue;
                let container = label.parentElement;
                for (let depth = 0; container && depth < 3; depth += 1, container = container.parentElement) {
                    const numberEl = Array.from(container.querySelectorAll('*'))
                        .find(el => el !== label && !label.contains(el) && /^\d+$/.test(normalizeText(el.textContent)) &&
                            !Array.from(el.children).some(child => /^\d+$/.test(normalizeText(child.textContent))));
                    if (numberEl) {
                        numberEl.style.setProperty('color', color, 'important');
                        numberEl.style.setProperty('font-weight', '700', 'important');
                        break;
                    }
                }
            }
        }

        // ---- Associate tracking: who has the route now vs. who was unassigned ---------------
        // key -> { current, previous: [], lastShown }. Kept in sessionStorage so a refresh keeps the history.
        const RF_ASSOC_STORE_KEY = 'rf.routeAssociates.v1';
        const rfRouteAssociates = new Map();
        try {
            const stored = JSON.parse(sessionStorage.getItem(RF_ASSOC_STORE_KEY) || '{}');
            const cutoff = Date.now() - 16 * 60 * 60 * 1000;
            for (const [key, value] of Object.entries(stored || {})) {
                if (value && Number(value.updatedAt || 0) > cutoff) rfRouteAssociates.set(key, value);
            }
        } catch (_) {}
        let rfAssocSaveTimer = null;
        function saveRouteAssociates() {
            if (rfAssocSaveTimer) return;
            rfAssocSaveTimer = setTimeout(() => {
                rfAssocSaveTimer = null;
                try { sessionStorage.setItem(RF_ASSOC_STORE_KEY, JSON.stringify(Object.fromEntries(rfRouteAssociates))); } catch (_) {}
            }, 1000);
        }

        function noteAssociate(key, login) {
            // Any time the person on a route changes, the earlier person goes on the "unassigned" list.
            if (!key || !login) return;
            const record = rfRouteAssociates.get(key) || { current: '', previous: [], updatedAt: 0 };
            if (record.current === login) return;
            if (record.current && !record.previous.includes(record.current)) record.previous.push(record.current);
            record.previous = record.previous.filter(name => name !== login);
            record.current = login;
            record.updatedAt = Date.now();
            rfRouteAssociates.set(key, record);
            saveRouteAssociates();
        }

        function findRouteAssociate(data) {
            // Walk the route response (not the package/container lists) for an associate login.
            const skipKeys = /^(containers|packages|items|carts|bags|history|packageHistory)$/i;
            const queue = [{ value: data, depth: 0, key: '' }];
            const seen = new Set();
            while (queue.length) {
                const { value, depth, key } = queue.shift();
                if (!value || typeof value !== 'object' || seen.has(value) || depth > 4) continue;
                seen.add(value);
                for (const [k, v] of Object.entries(value)) {
                    if (skipKeys.test(k)) continue;
                    if (/associate|assignee|assigned|picker|stager/i.test(k) || (rfLearnedAssocKey && k === rfLearnedAssocKey)) {
                        // Route Details can list several people in order, e.g. "kimcontr hajarizs":
                        // the last one has the route now, the earlier ones were unassigned.
                        if (Array.isArray(v)) {
                            const logins = v.map(item => {
                                if (typeof item === 'string') return normalizeAssociateLogin(item);
                                if (item && typeof item === 'object') {
                                    for (const field of ['login', 'alias', 'employeeLogin', 'associateLogin', 'userId', 'id', 'name']) {
                                        const login = typeof item[field] === 'string' ? normalizeAssociateLogin(item[field]) : null;
                                        if (login) return login;
                                    }
                                }
                                return null;
                            }).filter(Boolean);
                            if (logins.length) {
                                rfDiag.assocSource = `${key ? key + '.' : ''}${k}[]`;
                                rfLastAssociateList = logins;
                                return logins[logins.length - 1];
                            }
                            continue;
                        }
                        if (typeof v === 'string' && /\s/.test(v.trim())) {
                            const logins = v.trim().split(/[\s,]+/).map(normalizeAssociateLogin).filter(Boolean);
                            if (logins.length > 1) {
                                rfDiag.assocSource = `${key ? key + '.' : ''}${k}`;
                                rfLastAssociateList = logins;
                                return logins[logins.length - 1];
                            }
                        }
                        if (typeof v === 'string') {
                            const login = normalizeAssociateLogin(v);
                            if (login) { rfDiag.assocSource = `${key ? key + '.' : ''}${k}`; return login; }
                        } else if (v && typeof v === 'object' && !Array.isArray(v)) {
                            for (const field of ['login', 'alias', 'employeeLogin', 'associateLogin', 'userId', 'id', 'name']) {
                                const login = typeof v[field] === 'string' ? normalizeAssociateLogin(v[field]) : null;
                                if (login) { rfDiag.assocSource = `${key ? key + '.' : ''}${k}.${field}`; return login; }
                            }
                        }
                    }
                    if (v && typeof v === 'object') queue.push({ value: v, depth: depth + 1, key: k });
                }
            }
            return null;
        }

        let rfLastAssociateList = null;
        let rfLearnedAssocKey = '';
        const rfLastRouteData = new Map();   // route key -> latest Route Details response (for learning)

        // If the associate field has an unexpected name, find where the name shown in the
        // Stage table appears in the Route Details response and remember that field name.
        function learnAssociateKey(data, login) {
            if (!data || !login || rfLearnedAssocKey) return;
            const stack = [{ value: data, key: '', parentKey: '' }];
            const seen = new Set();
            while (stack.length) {
                const { value, key, parentKey } = stack.pop();
                if (typeof value === 'string') {
                    if (normalizeAssociateLogin(value) === login || value.split(/[\s,]+/).map(normalizeAssociateLogin).includes(login)) {
                        const learned = /^\d+$/.test(key) ? parentKey : key;
                        if (learned && !/^(containers|packages|label|id)$/i.test(learned)) {
                            rfLearnedAssocKey = learned;
                            rfDiag.assocSource = `learned:${learned}`;
                        }
                        return;
                    }
                    continue;
                }
                if (!value || typeof value !== 'object' || seen.has(value)) continue;
                seen.add(value);
                for (const [k, v] of Object.entries(value)) {
                    if (/^(containers|packages|items|packageHistory|history)$/i.test(k)) continue;
                    stack.push({ value: v, key: k, parentKey: key });
                }
            }
        }

        function rememberRouteAssociate(key, data) {
            rfLastAssociateList = null;
            rfLastRouteData.set(key, data);
            if (rfLastRouteData.size > 80) rfLastRouteData.delete(rfLastRouteData.keys().next().value);
            const login = findRouteAssociate(data);
            if (!login) return;
            // If Route Details lists everyone who had the route, replay them in order.
            if (Array.isArray(rfLastAssociateList) && rfLastAssociateList.length > 1) {
                for (const earlier of rfLastAssociateList.slice(0, -1)) noteAssociate(key, earlier);
            }
            noteAssociate(key, login);
        }

        function routeKeyForRow(row, routeIndex) {
            const routeCell = row.children[routeIndex];
            if (!routeCell) return '';
            const anchor = Array.from(routeCell.querySelectorAll('a'))
                .find(a => /^[A-Z]+\d+$/i.test(normalizeText(a.textContent)) || /^\S{12,}$/.test(normalizeText(a.textContent)));
            const routeId = normalizeText(anchor?.textContent || '').toUpperCase();
            const guidElement = routeCell.querySelector('[data-expand-link]') || row.querySelector('[data-expand-link]');
            const guid = normalizeText(guidElement?.getAttribute('data-expand-link') || '');
            return routeId && guid ? `${routeId}|${guid}` : '';
        }

        function showAssociateChanges(table, associateIndex, routeIndex) {
            for (const row of table.querySelectorAll('tbody tr')) {
                const cell = row.children[associateIndex];
                if (!cell) continue;
                const rowKey = routeKeyForRow(row, routeIndex);
                let extra = cell.querySelector('[data-rf-assoc]');
                const shownLogin = normalizeAssociateLogin(Array.from(cell.childNodes)
                    .filter(node => !(node.nodeType === 1 && node.hasAttribute('data-rf-assoc')))
                    .map(node => node.textContent).join(' '));
                if (rowKey && shownLogin && !rfLearnedAssocKey && rfLastRouteData.has(rowKey)) {
                    try {
                        learnAssociateKey(rfLastRouteData.get(rowKey), shownLogin);
                        if (rfLearnedAssocKey) rememberRouteAssociate(rowKey, rfLastRouteData.get(rowKey));
                    } catch (_) {}
                }
                // The Stage table itself changes name when someone else takes the route.
                if (rowKey && shownLogin) {
                    const known = rfRouteAssociates.get(rowKey);
                    if (!known || (known.lastShown !== shownLogin)) {
                        if (!known || !known.current || known.lastShown) noteAssociate(rowKey, shownLogin);
                        else if (shownLogin !== known.current && !known.previous.includes(shownLogin)) {
                            known.previous.push(shownLogin);   // table still shows the earlier person
                        }
                        const updated = rfRouteAssociates.get(rowKey);
                        if (updated) { updated.lastShown = shownLogin; saveRouteAssociates(); }
                    }
                }
                const record = rfRouteAssociates.get(rowKey);

                // Red = unassigned earlier, Blue = has the route now (from Route Details).
                const red = new Set(record ? record.previous : []);
                if (record && shownLogin && shownLogin !== record.current) red.add(shownLogin);
                const blue = record && record.current && shownLogin !== record.current ? record.current : '';

                // Colour the name SCC already shows.
                const nameTargets = cell.querySelectorAll('a').length ? Array.from(cell.querySelectorAll('a')) : [];
                for (const target of nameTargets) {
                    if (target.closest('[data-rf-assoc]')) continue;
                    const login = normalizeAssociateLogin(target.textContent);
                    let color = RF_ASSOCIATE_BLUE;
                    let weight = '400';
                    if (login && red.has(login)) { color = '#d0021b'; weight = '700'; }
                    for (const el of [target, ...target.querySelectorAll('*')]) {
                        el.style.setProperty('color', color, 'important');
                        el.style.setProperty('font-weight', weight, 'important');
                    }
                }

                // Add the missing names next to it.
                const parts = [];
                for (const name of red) if (name !== shownLogin) parts.push(`<span style="color:#d0021b;font-weight:700;">${escapeHtml(name)}</span>`);
                if (blue) parts.push(`<span style="color:${RF_ASSOCIATE_BLUE};font-weight:400;">${escapeHtml(blue)}</span>`);
                const html = parts.join(' → ');
                if (!html) {
                    if (extra) extra.remove();
                    continue;
                }
                // Earlier people go in front of the current name: "old (red) → current".
                const before = Boolean(shownLogin && record && shownLogin === record.current);
                if (extra && extra.getAttribute('data-rf-pos') !== (before ? 'before' : 'after')) { extra.remove(); extra = null; }
                if (!extra) {
                    extra = document.createElement('span');
                    extra.setAttribute('data-rf-assoc', '1');
                    extra.setAttribute('data-rf-pos', before ? 'before' : 'after');
                    extra.style.whiteSpace = 'nowrap';
                    if (before) { extra.style.marginRight = '6px'; cell.insertBefore(extra, cell.firstChild); }
                    else { extra.style.marginLeft = '6px'; cell.appendChild(extra); }
                }
                const fullHtml = before ? `${html} →` : `${shownLogin ? '→ ' : ''}${html}`;
                if (extra.getAttribute('data-rf-html') !== fullHtml) {
                    extra.innerHTML = fullHtml;
                    extra.setAttribute('data-rf-html', fullHtml);
                }
                extra.title = 'Red = unassigned earlier · last name = staging the route now (from Route Details)';
            }
        }

        function colorAssociateNames(table, associateIndex) {
            for (const row of table.querySelectorAll('tbody tr')) {
                const cell = row.children[associateIndex];
                if (!cell) continue;
                const targets = cell.querySelectorAll('a').length ? cell.querySelectorAll('a') : [cell];
                for (const target of targets) {
                    if (!/[a-z]/i.test(normalizeText(target.textContent))) continue;
                    for (const el of [target, ...target.querySelectorAll('*')]) {
                        el.style.setProperty('color', RF_ASSOCIATE_BLUE, 'important');
                        el.style.setProperty('font-weight', '400', 'important');
                    }
                }
            }
        }

        // ---- Timing alerts: long Duration and routes close to their Stage-by time -----------
        const RF_DURATION_ALERT_MINUTES = 3;     // Duration at or above this turns red
        const RF_AT_RISK_MINUTES = 15;           // this close to Stage-by time and not staged = At Risk

        function rfParseDurationMinutes(text) {
            const match = normalizeText(text).match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
            if (!match) return null;
            if (match[3] !== undefined) return Number(match[1]) * 60 + Number(match[2]) + Number(match[3]) / 60; // h:mm:ss
            return Number(match[1]) + Number(match[2]) / 60; // mm:ss
        }

        function rfMinutesUntil(clockText) {
            const match = normalizeText(clockText).match(/(\d{1,2}):(\d{2})/);
            if (!match) return null;
            const now = new Date();
            let diff = (Number(match[1]) * 60 + Number(match[2])) - (now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60);
            if (diff < -12 * 60) diff += 24 * 60;
            if (diff > 12 * 60) diff -= 24 * 60;
            return diff;
        }

        function applyStageTimingAlerts(table, headers) {
            const durationIndex = headers.findIndex(h => h.includes('duration'));
            const stageTimeIndex = headers.findIndex(h => h.includes('stage time'));
            const stageByIndex = headers.findIndex(h => h.includes('stage by'));
            const statusIndex = headers.findIndex(h => h.replace(/[^a-z]/g, '') === 'status');

            for (const row of table.querySelectorAll('tbody tr')) {
                const cells = row.children;

                // 1) Duration >= 3 min -> red
                const durationCell = durationIndex >= 0 ? cells[durationIndex] : null;
                if (durationCell) {
                    const target = Array.from(durationCell.querySelectorAll('*')).find(el => !el.children.length && rfParseDurationMinutes(el.textContent) !== null) ||
                        (rfParseDurationMinutes(durationCell.textContent) !== null ? durationCell : null);
                    for (const el of durationCell.querySelectorAll('[data-rf-duration-alert]')) {
                        if (el !== target) { el.style.removeProperty('color'); el.style.removeProperty('font-weight'); el.removeAttribute('data-rf-duration-alert'); }
                    }
                    if (target) {
                        const minutes = rfParseDurationMinutes(target.textContent);
                        if (minutes >= RF_DURATION_ALERT_MINUTES) {
                            target.style.setProperty('color', '#d0021b', 'important');
                            target.style.setProperty('font-weight', '700', 'important');
                            target.setAttribute('data-rf-duration-alert', '1');
                        } else if (target.hasAttribute('data-rf-duration-alert')) {
                            target.style.removeProperty('color');
                            target.style.removeProperty('font-weight');
                            target.removeAttribute('data-rf-duration-alert');
                        }
                    }
                }

                // 2) Stage Time: At Risk / Late badge
                const stageTimeCell = stageTimeIndex >= 0 ? cells[stageTimeIndex] : null;
                if (!stageTimeCell) continue;
                let badge = stageTimeCell.querySelector('[data-rf-risk]');
                const status = statusIndex >= 0 && cells[statusIndex] ? normalizeText(cells[statusIndex].textContent).toLowerCase() : '';
                const minutesLeft = stageByIndex >= 0 && cells[stageByIndex] ? rfMinutesUntil(cells[stageByIndex].textContent) : null;
                let text = '';
                let color = '';
                if (minutesLeft !== null && status && status !== 'staged' && status !== 'departed') {
                    if (minutesLeft < 0) { text = `⚠ LATE ${Math.ceil(-minutesLeft)}m`; color = '#d0021b'; }
                    else if (minutesLeft <= RF_AT_RISK_MINUTES) { text = `⚠ AT RISK ${Math.floor(minutesLeft)}m`; color = '#e67700'; }
                }
                if (!text) {
                    if (badge) badge.remove();
                    continue;
                }
                if (!badge) {
                    badge = document.createElement('span');
                    badge.setAttribute('data-rf-risk', '1');
                    Object.assign(badge.style, { marginLeft: '6px', fontSize: '11px', fontWeight: '700', whiteSpace: 'nowrap', padding: '1px 6px', borderRadius: '9px', color: '#fff' });
                    stageTimeCell.appendChild(badge);
                }
                if (badge.textContent !== text) badge.textContent = text;
                badge.style.background = color;
                badge.title = minutesLeft < 0
                    ? `Past the Stage-by time by ${Math.ceil(-minutesLeft)} minute(s) and not staged yet.`
                    : `${Math.floor(minutesLeft)} minute(s) left until the Stage-by time.`;
            }
        }

        // ---- Long rush route IDs -> "1H" ----------------------------------------------------
        function showOneHourRouteLabels(table, routeIndex) {
            for (const row of table.querySelectorAll('tbody tr')) {
                const cell = row.children[routeIndex];
                if (!cell) continue;
                // Route ID is normally a link; fall back to any text-only element in the cell.
                const routeEls = cell.querySelectorAll('a').length
                    ? Array.from(cell.querySelectorAll('a')).filter(a => !a.closest('[data-rf-1h-tag]'))
                    : Array.from(cell.querySelectorAll('span, div, p')).filter(el => !el.children.length && !el.hasAttribute('data-rf-3h') && !el.hasAttribute('data-rf-1h-tag'));
                for (const anchor of routeEls) {
                    const text = normalizeText(anchor.textContent);

                    // Long route IDs (12+ characters, e.g. amzn1.flex..., ...OVERFLOW...) = 1-hour routes:
                    // hide the long text and show an orange "1H" tag that opens the same route.
                    const isLong = /^\S{12,}$/.test(text);
                    let oneHourTag = anchor.nextElementSibling && anchor.nextElementSibling.hasAttribute('data-rf-1h-tag') ? anchor.nextElementSibling : null;
                    if (isLong) {
                        if (anchor.style.display !== 'none') {
                            anchor.setAttribute('data-rf-1h', '1');
                            anchor.style.setProperty('display', 'none', 'important');
                        }
                        if (!oneHourTag) {
                            oneHourTag = document.createElement('span');
                            oneHourTag.setAttribute('data-rf-1h-tag', '1');
                            oneHourTag.textContent = '1H';
                            Object.assign(oneHourTag.style, {
                                display: 'inline-block', fontSize: '13px', fontWeight: '700', color: '#fff',
                                background: '#c2410c', borderRadius: '9px', padding: '1px 8px', cursor: 'pointer'
                            });
                            oneHourTag.addEventListener('click', event => { event.preventDefault(); anchor.click(); });
                            anchor.insertAdjacentElement('afterend', oneHourTag);
                        }
                        oneHourTag.title = text;
                        continue;
                    }
                    if (anchor.hasAttribute('data-rf-1h')) {
                        anchor.removeAttribute('data-rf-1h');
                        anchor.style.removeProperty('display');
                    }
                    if (oneHourTag) oneHourTag.remove();

                    // Routes starting with Z are 3-hour routes: show "ZR81 - (3H)".
                    const isThreeHour = /^Z[A-Z]*\d+$/i.test(text);
                    let tag = anchor.nextElementSibling && anchor.nextElementSibling.hasAttribute('data-rf-3h') ? anchor.nextElementSibling : null;
                    if (isThreeHour && !tag) {
                        tag = document.createElement('span');
                        tag.setAttribute('data-rf-3h', '1');
                        tag.textContent = ' - (3H)';
                        Object.assign(tag.style, { fontWeight: '700', color: '#0f766e', whiteSpace: 'nowrap' });
                        anchor.insertAdjacentElement('afterend', tag);
                    } else if (!isThreeHour && tag) {
                        tag.remove();
                    }
                }
            }
        }

        // ---- Column widths: narrower Duration / Stage Time, wider Associate -----------------
        const RF_COLUMN_WIDTHS = [
            { match: h => h.includes('duration'), width: '90px' },
            { match: h => h.includes('stage time'), width: '120px' },
            { match: h => h.replace(/[^a-z]/g, '') === 'associate', width: '230px', min: true }
        ];

        function applyColumnWidths(table, headers) {
            const headerRows = Array.from(table.querySelectorAll('thead tr'));
            for (const rule of RF_COLUMN_WIDTHS) {
                const index = headers.findIndex(rule.match);
                if (index < 0) continue;
                for (const headerRow of headerRows) {
                    const th = headerRow.children[index];
                    if (!th || th.getAttribute('data-rf-width') === rule.width) continue;
                    th.setAttribute('data-rf-width', rule.width);
                    // Header titles stay on one line; the column never gets narrower than its title.
                    th.style.setProperty('white-space', 'nowrap', 'important');
                    if (rule.min) th.style.setProperty('min-width', rule.width, 'important');
                    else th.style.setProperty('width', rule.width, 'important');
                    // The search box above each column sets its width, so size it to the column.
                    for (const input of th.querySelectorAll('input, select')) {
                        input.style.setProperty('width', '100%', 'important');
                        input.style.setProperty('min-width', '0', 'important');
                        input.style.setProperty('box-sizing', 'border-box', 'important');
                    }
                    for (const wrapper of th.querySelectorAll('div, span')) {
                        if (wrapper.querySelector('input, select')) wrapper.style.setProperty('min-width', '0', 'important');
                    }
                }
            }
        }

        function applyReadyStatusColor() {
            ensureStatusColorStyle();
            for (const table of document.querySelectorAll('table')) {
                const headerRow = table.querySelector('thead tr');
                if (!headerRow) continue;
                const headers = Array.from(headerRow.children).map(cell => normalizeText(cell.textContent).toLowerCase());
                const statusIndex = headers.indexOf('status');
                if (headers.indexOf('route id') < 0) continue;
                const associateIndex = headers.indexOf('associate');
                const routeIdIndex = headers.findIndex(h => h.includes('route id'));
                if (associateIndex >= 0) {
                    try {
                        if (routeIdIndex >= 0) showAssociateChanges(table, associateIndex, routeIdIndex);
                        else colorAssociateNames(table, associateIndex);
                    } catch (_) {}
                }
                if (routeIdIndex >= 0) {
                    try { showOneHourRouteLabels(table, routeIdIndex); } catch (_) {}
                }
                try { applyStageTimingAlerts(table, headers); } catch (_) {}
                try { applyColumnWidths(table, headers); } catch (_) {}
                if (statusIndex < 0) continue;

                for (const row of table.querySelectorAll('tbody tr')) {
                    const cell = row.children[statusIndex];
                    if (!cell) continue;
                    const statusText = normalizeText(cell.textContent).toLowerCase();
                    if (statusText === 'ready') recolorStatusCell(cell, 'blue');
                    else if (statusText === 'not ready') recolorStatusCell(cell, 'red');
                    else for (const element of [cell, ...cell.querySelectorAll('[data-rf-dot]')]) {
                        if (element.hasAttribute('data-rf-dot')) rfRestoreDotColor(element);
                    }
                }
            }
        }

        async function refreshStageProgressCounts(reason = 'timer') {
            if (stageProgressRefreshInProgress || scanInProgress || sharedForceInProgress || zoneRefreshInProgress) {
                rfDiag.lastStep = `progress skipped (busy: ${[stageProgressRefreshInProgress && 'progress', scanInProgress && 'scan', sharedForceInProgress && 'force', zoneRefreshInProgress && 'zone'].filter(Boolean).join(',')})`;
                return;
            }
            const stationCode = getStationCode();
            if (!stationCode) { rfDiag.lastStep = 'no station code'; return; }

            const allRows = discoverStageProgressRows();
            if (!allRows.length) { rfDiag.lastStep = 'no table rows found'; return; }
            rfDiag.progressRuns += 1;
            rfDiag.lastStep = `progress: ${allRows.length} rows`;

            // Amazon's Stage row is already enough to know that Ready/Partially staged/Staged
            // routes have finished stowing, so fix those rows without a Route Details request.
            for (const row of allRows) {
                const status = normalizeText(row.status).toLowerCase();
                if (!['ready', 'partially staged', 'staged'].includes(status)) continue;
                if (!Number.isFinite(row.displayedTotal)) continue;
                const existingRecord = stageProgressCache.get(`${row.routeId}|${row.guid}`);
                if (existingRecord && existingRecord.packageCountFromApi) continue;
                stageProgressCache.set(`${row.routeId}|${row.guid}`, {
                    completed: row.displayedTotal,
                    total: row.displayedTotal,
                    fetchedAt: Date.now(),
                    inferredFromStatus: true
                });
            }
            applyStageProgressDisplay();

            const unique = new Map();
            for (const row of allRows) {
                const rowStatus = normalizeText(row.status).toLowerCase();
                if (!['not ready', 'ready', 'partially staged', 'staged'].includes(rowStatus)) continue;
                if (!unique.has(row.guid) || row.visible) unique.set(row.guid, row);
            }

            const now = Date.now();
            const pending = Array.from(unique.values()).filter(row => {
                const record = stageProgressCache.get(`${row.routeId}|${row.guid}`);
                if (!record || !Number.isFinite(record.fetchedAt)) return true;
                // Ready-family rows: the native Progress number counts containers (often 1/1 once a
                // cart is picked), so fetch the real package count once, then recheck every 2 minutes.
                if (normalizeText(row.status).toLowerCase() !== 'not ready') {
                    if (!record.packageCountFromApi) return true;
                    // Someone is staging this route: check every 30 s so a re-assignment shows quickly.
                    const beingStaged = Boolean(rfRouteAssociates.get(`${row.routeId}|${row.guid}`)?.current);
                    return now - record.fetchedAt >= (beingStaged ? RF_STAGE_ACTIVE_RECHECK_MS : RF_STAGE_PROGRESS_COMPLETE_RECHECK_MS);
                }
                const complete = Number.isFinite(record.total) && record.total > 0 && record.completed >= record.total;
                const minimumAge = complete ? RF_STAGE_PROGRESS_COMPLETE_RECHECK_MS : RF_STAGE_PROGRESS_REFRESH_MS - 1000;
                return now - record.fetchedAt >= minimumAge;
            });
            rfDiag.progressRoutes = pending.length;
            if (!pending.length) {
                refreshStagePackageIssues(reason).catch(error => rfWarn('[ISSUES] Package issue refresh failed.', error));
                return;
            }

            stageProgressRefreshInProgress = true;
            let nextIndex = 0;

            async function worker() {
                while (true) {
                    const index = nextIndex++;
                    if (index >= pending.length) return;
                    const route = pending[index];
                    try {
                        const data = await zoneApiCall(`${route.routeId} live stow progress`, {
                            resourcePath: `/apigw/route/${route.guid}/stationCode/${stationCode}`,
                            httpMethod: 'get',
                            processName: 'routeStaging',
                            requestParams: { date: [formatApiDate()] }
                        }, 2);
                        const routeStatus = normalizeText(route.status).toLowerCase();
                        let routeResult = null;
                        try { routeResult = routeResultFromApi(data, route); } catch (_) { routeResult = null; }
                        // Packages can sit at the top level or inside carts/bags, so walk the whole
                        // response and collect every TBA with its container states.
                        const deepPackages = collectRoutePackagesDeep(data);
                        const deepNotStowed = deepPackages.filter(pkg => !pkg.stowed).map(pkg => pkg.id);
                        try { rememberRouteAssociate(`${route.routeId}|${route.guid}`, data); } catch (_) {}

                        if (!rfReadyRouteDebugLogged.has(route.routeId)) {
                            rfReadyRouteDebugLogged.add(route.routeId);
                            rfLog(`[PROGRESS] ${route.routeId} (${route.status}) packages: top-level=${routeResult ? routeResult.totalPackages : 'n/a'}, deep=${deepPackages.length}, deep not stowed=${deepNotStowed.length}.`, {
                                topLevelKeys: Object.keys(data || {}),
                                routeKeys: Object.keys(data?.route || {})
                            });
                        }

                        if (routeStatus !== 'not ready') {
                            // Ready / Partially staged / Staged: show total packages, like Route Details.
                            const packageTotal = Math.max(routeResult ? routeResult.totalPackages : 0, deepPackages.length);
                            if (packageTotal > 0) {
                                stageProgressCache.set(`${route.routeId}|${route.guid}`, {
                                    completed: packageTotal,
                                    total: packageTotal,
                                    notStowedPackages: deepNotStowed,
                                    fetchedAt: Date.now(),
                                    inferredFromStatus: false,
                                    packageCountFromApi: true
                                });
                            }
                        } else if (routeResult) {
                            const notStowed = new Set(routeResult.notStowedPackages || []);
                            deepNotStowed.forEach(id => notStowed.add(id));
                            stageProgressCache.set(`${route.routeId}|${route.guid}`, {
                                completed: routeResult.stowedCount,
                                total: Math.max(routeResult.totalPackages, deepPackages.length),
                                notStowedPackages: Array.from(notStowed),
                                fetchedAt: Date.now(),
                                inferredFromStatus: false
                            });
                        } else if (deepPackages.length) {
                            stageProgressCache.set(`${route.routeId}|${route.guid}`, {
                                completed: deepPackages.length - deepNotStowed.length,
                                total: deepPackages.length,
                                notStowedPackages: deepNotStowed,
                                fetchedAt: Date.now(),
                                inferredFromStatus: false
                            });
                        }
                        if (!routeResult) {
                            applyStageProgressDisplay();
                            continue;
                        }

                        // Reuse the same response for zone learning when possible; no extra API call.
                        try {
                            await learnZoneForRoute(route, routeResult, null, { allowHistory: false });
                        } catch (_) {}
                        applyStageProgressDisplay();
                    } catch (error) {
                        rfWarn(`[PROGRESS] ${route.routeId} (${route.status}) live stow refresh failed during ${reason}: ${error?.message || error}`, error);
                    }
                }
            }

            try {
                const workerCount = Math.min(RF_STAGE_PROGRESS_CONCURRENCY, pending.length);
                await Promise.all(Array.from({ length: workerCount }, () => worker()));
            } finally {
                stageProgressRefreshInProgress = false;
                applyStageProgressDisplay();
                refreshStagePackageIssues(reason).catch(error => rfWarn('[ISSUES] Package issue refresh failed.', error));
            }
        }

        const rfReadyRouteDebugLogged = new Set();

        function countUniqueTbaIdsDeep(value) {
            const ids = new Set();
            const seen = new Set();
            const stack = [value];
            let steps = 0;
            while (stack.length && steps < 200000) {
                steps += 1;
                const item = stack.pop();
                if (typeof item === 'string') {
                    const text = item.trim().toUpperCase();
                    if (/^TBA\d{6,}$/.test(text)) ids.add(text);
                    continue;
                }
                if (!item || typeof item !== 'object' || seen.has(item)) continue;
                seen.add(item);
                if (Array.isArray(item)) item.forEach(child => stack.push(child));
                else Object.values(item).forEach(child => stack.push(child));
            }
            return ids.size;
        }

        function collectRoutePackagesDeep(value) {
            const packages = new Map();
            const seen = new Set();
            const stack = [value];
            let steps = 0;
            while (stack.length && steps < 200000) {
                steps += 1;
                const item = stack.pop();
                if (!item || typeof item !== 'object' || seen.has(item)) continue;
                seen.add(item);
                if (Array.isArray(item)) {
                    item.forEach(child => stack.push(child));
                    continue;
                }
                const idText = [item.label, item.id, item.trackingId, item.scannableId, item.containerId]
                    .map(v => (typeof v === 'string' ? v.trim().toUpperCase() : ''))
                    .find(v => /^TBA\d{6,}$/.test(v));
                if (idText) {
                    const entry = packages.get(idText) || { id: idText, stowed: false };
                    const states = []
                        .concat(Array.isArray(item.containerStates) ? item.containerStates : [])
                        .concat(Array.isArray(item.states) ? item.states : [])
                        .map(v => String(v).toUpperCase());
                    if (states.includes('STOWED') || item.stowed === true || item.isStowed === true) entry.stowed = true;
                    packages.set(idText, entry);
                }
                Object.values(item).forEach(child => stack.push(child));
            }
            return Array.from(packages.values());
        }

        // ---- Problem Solve / Missing badges -------------------------------------------------
        // For Not Ready routes that are partly stowed, every not-stowed package is checked:
        //   PS      = package status, or any history event, mentions Problem Solve
        //   Missing = package is still INDUCTED (inducted but never stowed)
        //   Other   = any other status (listed in the tooltip)
        // Completely unstowed routes are skipped, because every package there is simply waiting.

        function isProblemSolveText(value) {
            // Covers "Problem Solve Required", "Marked For Problem", PROBLEM_SOLVE_*, etc.
            return /PROBLEM/i.test(String(value || ''));
        }

        function isMissingText(value) {
            return /(^|[^A-Z])MISSING([^A-Z]|$)/i.test(String(value || ''));
        }

        async function fetchStagePackageIssueStatus(packageId, stationCode) {
            const id = normalizeText(packageId).toUpperCase();
            const cached = stagePackageStatusCache.get(id);
            if (cached && Date.now() - cached.checkedAt < RF_ISSUE_PACKAGE_CACHE_MS) return cached;

            const detailData = await zoneApiCall(`${id} issue Package Detail`, {
                resourcePath: '/os/getPackageDetailData',
                httpMethod: 'get',
                processName: 'oculus',
                requestParams: { trackingId: [id], nodeId: [stationCode] }
            }, 2);
            const packageData = detailData?.packageDetail?.packageData || detailData?.packageData || {};
            const status = normalizeText(packageData.packageStatus || packageData.status || '').toUpperCase() || 'UNKNOWN';

            let problemSolve = isProblemSolveText(status);
            if (!problemSolve) {
                for (const [field, fieldValue] of Object.entries(packageData || {})) {
                    if (!/status|state|reason|problem/i.test(field)) continue;
                    if (typeof fieldValue === 'string' && isProblemSolveText(fieldValue)) { problemSolve = true; break; }
                    if (typeof fieldValue === 'boolean' && fieldValue && /problem/i.test(field)) { problemSolve = true; break; }
                }
            }
            let problemSolveTime = 0;
            let problemSolveBy = '';
            let missingReason = '';
            for (const [field, fieldValue] of Object.entries(packageData || {})) {
                if (!/reason|substatus/i.test(field) || typeof fieldValue !== 'string') continue;
                if (isMissingText(fieldValue) || /NOT[\s_-]*FOUND/i.test(fieldValue)) { missingReason = normalizeText(fieldValue); break; }
            }
            let missingFlag = isMissingText(status) || Boolean(missingReason);
            const record = { packageId: id, status, problemSolve, problemSolveTime, problemSolveBy, missingFlag, missingReason, checkedAt: Date.now() };
            stagePackageStatusCache.set(id, record);
            return record;
        }

        async function refreshStagePackageIssues(reason = 'timer') {
            if (stagePackageIssueRefreshInProgress || scanInProgress || sharedForceInProgress) return;
            const stationCode = getStationCode();
            if (!stationCode) return;

            const now = Date.now();
            const candidates = [];
            const seen = new Set();
            for (const row of discoverStageProgressRows()) {
                const key = `${row.routeId}|${row.guid}`;
                if (seen.has(key)) continue;
                seen.add(key);

                const rowIsReadyFamily = normalizeText(row.status).toLowerCase() !== 'not ready';
                const progress = stageProgressCache.get(key);
                const notStowed = Array.isArray(progress?.notStowedPackages) ? progress.notStowedPackages : null;
                if (!notStowed || !notStowed.length) {
                    if (notStowed) stagePackageIssueCache.set(key, { signature: '', problemSolve: [], missing: [], other: [], failed: 0, checkedAt: now });
                    else stagePackageIssueCache.delete(key);
                    continue;
                }
                if (notStowed.length > RF_ISSUE_MAX_PACKAGES_PER_ROUTE) {
                    stagePackageIssueCache.set(key, { skipped: true, notStowedCount: notStowed.length, checkedAt: now });
                    continue;
                }
                const existing = stagePackageIssueCache.get(key);
                const signature = notStowed.slice().sort().join(',');
                if (existing && !existing.skipped && existing.signature === signature && now - existing.checkedAt < RF_ISSUE_ROUTE_RECHECK_MS) continue;
                candidates.push({ key, routeId: row.routeId, packages: notStowed.slice(), signature, partlyStowed: rowIsReadyFamily || progress.completed > 0 });
            }
            applyStagePackageIssueDisplay();
            rfDiag.issueRoutes = candidates.length;
            if (!candidates.length) return;
            rfLog(`[ISSUES] Checking ${candidates.length} route(s) (${reason}).`);

            stagePackageIssueRefreshInProgress = true;
            let nextIndex = 0;
            async function worker() {
                while (true) {
                    const index = nextIndex++;
                    if (index >= candidates.length) return;
                    const candidate = candidates[index];
                    const problemSolve = [];
                    const missing = [];
                    const other = [];
                    let failed = 0;
                    let checked = 0;
                    const previous = stagePackageIssueCache.get(candidate.key);
                    if (!previous || previous.skipped) {
                        stagePackageIssueCache.set(candidate.key, { checking: true, checked: 0, totalToCheck: candidate.packages.length, checkedAt: Date.now() });
                        applyStagePackageIssueDisplay();
                    }
                    for (const packageId of candidate.packages) {
                        try {
                            const record = await fetchStagePackageIssueStatus(packageId, stationCode);
                            // Missing = marked MISSING, or (on a route that has started stowing)
                            // still INDUCTED while the rest of the route was stowed.
                            const isMissing = record.missingFlag || (candidate.partlyStowed && record.status === 'INDUCTED');
                            if (record.problemSolve) problemSolve.push(record);
                            if (isMissing) missing.push(record);
                            if (!record.problemSolve && !isMissing && record.status !== 'INDUCTED') other.push(record);
                        } catch (error) {
                            failed += 1;
                            rfWarn(`[ISSUES] ${candidate.routeId} ${packageId} check failed during ${reason}.`, error);
                        }
                        checked += 1;
                        const current = stagePackageIssueCache.get(candidate.key);
                        if (current && current.checking) {
                            current.checked = checked;
                            applyStagePackageIssueDisplay();
                        }
                    }
                    rfLog(`[ISSUES] ${candidate.routeId}: checked ${checked}, PS ${problemSolve.length}, Missing ${missing.length}, other ${other.length}, failed ${failed}.`);
                    stagePackageIssueCache.set(candidate.key, {
                        signature: candidate.signature,
                        problemSolve,
                        missing,
                        other,
                        failed,
                        checkedAt: Date.now()
                    });
                    applyStagePackageIssueDisplay();
                }
            }
            try {
                const workerCount = Math.min(RF_ISSUE_CONCURRENCY, candidates.length);
                await Promise.all(Array.from({ length: workerCount }, () => worker()));
            } finally {
                stagePackageIssueRefreshInProgress = false;
                applyStagePackageIssueDisplay();
            }
        }

        function stagePackageIssueTooltip(record) {
            if (record.checking) return 'SCC Route Forcer is checking the not-stowed packages of this route…';
            if (record.skipped) {
                return `${record.notStowedCount} packages not stowed — more than ${RF_ISSUE_MAX_PACKAGES_PER_ROUTE}, so they were not checked one by one.`;
            }
            const lines = [];
            if (record.problemSolve.length) {
                lines.push('PROBLEM SOLVE:');
                for (const pkg of record.problemSolve) {
                    const when = pkg.problemSolveTime ? ` at ${formatLocalTimestamp(pkg.problemSolveTime)}` : '';
                    const who = pkg.problemSolveBy ? ` by ${pkg.problemSolveBy}` : '';
                    lines.push(`  ${pkg.packageId} — ${pkg.status}${pkg.missingReason ? ` (${pkg.missingReason})` : ''}${when}${who}`);
                }
            }
            if (record.missing.length) {
                lines.push('MISSING:');
                for (const pkg of record.missing) lines.push(`  ${pkg.packageId} — ${pkg.status}${pkg.missingReason ? ` (${pkg.missingReason})` : ''}`);
            }
            if (record.other.length) {
                lines.push('OTHER NOT-STOWED STATUS:');
                for (const pkg of record.other) lines.push(`  ${pkg.packageId} — ${pkg.status}`);
            }
            if (record.failed) lines.push(`${record.failed} package(s) could not be checked.`);
            lines.push(`Checked ${formatLocalTimestamp(record.checkedAt)} by SCC Route Forcer`);
            return lines.join('\n');
        }

        function applyStagePackageIssueDisplay() {
            for (const table of document.querySelectorAll('table')) {
                const headerRow = table.querySelector('thead tr');
                if (!headerRow) continue;
                const headers = Array.from(headerRow.children).map(cell => normalizeText(cell.textContent).toLowerCase());
                const routeIndex = headers.findIndex(h => h.startsWith('route id'));
                const typeIndex = headers.findIndex(h => h === 'type' || h.startsWith('type'));
                if (routeIndex < 0) continue;
                rfDiag.typeColumn = typeIndex >= 0 ? 'yes' : 'no';
                if (typeIndex < 0) continue;

                for (const row of table.querySelectorAll('tbody tr')) {
                    const cells = Array.from(row.children);
                    if (cells.length <= Math.max(routeIndex, typeIndex)) continue;
                    const routeCell = cells[routeIndex];
                    const anchor = Array.from(routeCell.querySelectorAll('a'))
                        .find(a => /^[A-Z]+\d+$/i.test(normalizeText(a.textContent)));
                    const routeId = normalizeText(anchor?.textContent || '').toUpperCase();
                    const guidElement = routeCell.querySelector('[data-expand-link]') || row.querySelector('[data-expand-link]');
                    const guid = normalizeText(guidElement?.getAttribute('data-expand-link') || '');
                    const typeCell = cells[typeIndex];
                    let badge = typeCell.querySelector('[data-rf-issue-badge]');
                    const record = routeId && guid ? stagePackageIssueCache.get(`${routeId}|${guid}`) : null;

                    if (!record) {
                        if (badge) badge.remove();
                        continue;
                    }
                    if (!badge) {
                        badge = document.createElement('span');
                        badge.setAttribute('data-rf-issue-badge', '1');
                        Object.assign(badge.style, {
                            display: 'inline-flex',
                            gap: '8px',
                            marginLeft: '6px',
                            fontSize: '12px',
                            fontWeight: '700',
                            lineHeight: '16px',
                            whiteSpace: 'nowrap',
                            cursor: 'help',
                            verticalAlign: 'middle'
                        });
                        typeCell.appendChild(badge);
                    }
                    let html;
                    if (record.checking) {
                        html = `<span style="color:#9aa0a6;">checking ${record.checked}/${record.totalToCheck}…</span>`;
                    } else if (record.skipped) {
                        html = `<span style="color:#565959;">${record.notStowedCount} left</span>`;
                    } else {
                        const missingCount = record.missing.length;
                        const psCount = record.problemSolve.length;
                        const missingColor = missingCount ? '#d0021b' : '#9aa0a6';
                        const psColor = psCount ? '#7b1fa2' : '#9aa0a6';
                        html = `<span style="color:${missingColor};">Missing ${missingCount}</span>` +
                            `<span style="color:${psColor};">PS ${psCount}</span>`;
                    }
                    if (badge.getAttribute('data-rf-html') !== html) {
                        badge.innerHTML = html;
                        badge.setAttribute('data-rf-html', html);
                    }
                    badge.title = stagePackageIssueTooltip(record);
                }
            }
        }

        async function zoneApiCall(label, payload, attempts = 2) {
            let lastError = null;
            for (let attempt = 1; attempt <= attempts; attempt++) {
                try {
                    return await apiProxyRequest(payload);
                } catch (error) {
                    lastError = error;
                    if (attempt < attempts) await sleep(API_RETRY_BASE_DELAY_MS * attempt);
                }
            }
            throw new Error(`${label} failed: ${lastError?.message || 'unknown API error'}`);
        }

        function getSharedPackageHistory(packageId, fetcher) {
            const id = normalizeText(packageId).toUpperCase();
            if (packageHistoryDataCache.has(id)) return packageHistoryDataCache.get(id);
            const promise = Promise.resolve().then(fetcher).catch(error => {
                packageHistoryDataCache.delete(id);
                throw error;
            });
            packageHistoryDataCache.set(id, promise);
            return promise;
        }

        function routeZoneEvidenceFromHistory(historyData, routeCode) {
            const routeId = normalizeText(routeCode).toUpperCase();
            const history = Array.isArray(historyData?.packageHistory)
                ? historyData.packageHistory
                : Array.isArray(historyData?.history)
                    ? historyData.history
                    : [];

            const candidates = history
                .map(event => {
                    const zone = normalizeSortZone(event?.sortZone);
                    const eventRoute = normalizeText(event?.routeCode || '').toUpperCase();
                    const operations = Array.isArray(event?.operation) ? event.operation.map(op => normalizeText(op).toUpperCase()) : [];
                    return {
                        zone,
                        eventRoute,
                        operations,
                        evidenceTime: Number(event?.stateTime || event?.timestamp || 0)
                    };
                })
                .filter(event => event.zone && event.eventRoute === routeId && event.operations.includes('ROUTE_ASSIGNMENT'))
                .sort((a, b) => b.evidenceTime - a.evidenceTime);

            return candidates[0] || null;
        }

        async function learnZoneForRoute(route, routeResult, historyFetcher, options = {}) {
            const routeId = normalizeText(route?.routeId).toUpperCase();
            const prefix = routePrefixFromCode(routeId);
            if (!prefix || !routeResult) return cachedZone(routeId);

            if (zoneLearnInFlight.has(prefix)) return zoneLearnInFlight.get(prefix);

            const work = (async () => {
                const cachedRecord = cachedZoneRecord(routeId);
                const existing = cachedRecord && cachedRecord.source !== 'station-layout' ? cachedRecord : null;
                const directZone = normalizeSortZone(routeResult.zoneCandidate);
                const existingAge = existing ? Date.now() - Number(existing.updatedAt || 0) : Infinity;
                const directConflict = directZone && existing && existing.zone !== directZone;

                if (directZone && !directConflict) {
                    upsertStageZoneRecord(routeId, directZone, 'route-api', Date.now());
                    return directZone;
                }

                const historyAllowed = options.allowHistory !== false && typeof historyFetcher === 'function';
                const needsHistory = directConflict || !existing || existingAge >= RF_ZONE_CACHE_MAX_AGE_MS || options.forceHistory === true;
                if (!needsHistory || !historyAllowed) {
                    return directConflict ? existing?.zone || null : directZone || existing?.zone || null;
                }

                const packageIds = Array.from(new Set(routeResult.allPackageIds || [
                    ...(routeResult.notStowedPackages || []),
                    ...(routeResult.stowedPackages || [])
                ])).slice(0, RF_ZONE_HISTORY_PACKAGE_LIMIT);

                for (const packageId of packageIds) {
                    try {
                        const historyData = await historyFetcher(packageId);
                        const evidence = routeZoneEvidenceFromHistory(historyData, routeId);
                        if (!evidence) continue;

                        upsertStageZoneRecord(routeId, evidence.zone, 'package-history', evidence.evidenceTime || Date.now());
                        return evidence.zone;
                    } catch (error) {
                        if (options.log) options.log(`[ZONE] [${routeId}] ${packageId} history lookup failed: ${error.message}`);
                    }
                }

                if (directConflict && options.log) {
                    options.log(`[ZONE] [${routeId}] Cache conflict ${existing.zone} vs route API ${directZone}; no package-history confirmation, keeping ${existing.zone}.`);
                    return existing.zone;
                }

                return directZone || existing?.zone || null;
            })();

            zoneLearnInFlight.set(prefix, work);
            try {
                return await work;
            } finally {
                zoneLearnInFlight.delete(prefix);
            }
        }

        async function refreshZoneMappingsFromStage(reason = 'background', options = {}) {
            if (zoneRefreshInProgress || scanInProgress || sharedForceInProgress) return false;

            if (stageProgressRefreshInProgress) {
                if (options.waitForProgress !== true) return false;
                const deadline = Date.now() + 10000;
                while (stageProgressRefreshInProgress && Date.now() < deadline) {
                    await sleep(100);
                }
                if (stageProgressRefreshInProgress) return false;
            }

            const stationCode = getStationCode();
            if (!stationCode) return false;

            const routes = discoverAllStageRoutesForZones();
            if (!routes.length) return false;

            const representatives = [];
            const seenPrefixes = new Set();
            for (const route of routes) {
                const prefix = routePrefixFromCode(route.routeId);
                if (!prefix || seenPrefixes.has(prefix)) continue;
                seenPrefixes.add(prefix);
                representatives.push(route);
            }

            zoneRefreshInProgress = true;
            let nextIndex = 0;

            async function worker() {
                while (true) {
                    const index = nextIndex++;
                    if (index >= representatives.length) return;
                    const route = representatives[index];
                    try {
                        const data = await zoneApiCall(`${route.routeId} zone Route Details`, {
                            resourcePath: `/apigw/route/${route.guid}/stationCode/${stationCode}`,
                            httpMethod: 'get',
                            processName: 'routeStaging',
                            requestParams: { date: [formatApiDate()] }
                        });
                        const routeResult = routeResultFromApi(data, route);
                        const fetchFreshHistory = packageId => zoneApiCall(
                            `${packageId} zone Package History`,
                            {
                                resourcePath: '/os/getPackageHistoryData',
                                httpMethod: 'post',
                                processName: 'oculus',
                                requestBody: {
                                    packageId,
                                    pageSize: 100,
                                    pageToken: null,
                                    startTime: null,
                                    endTime: null
                                }
                            }
                        );

                        await learnZoneForRoute(
                            route,
                            routeResult,
                            packageId => options.freshHistory === true
                                ? fetchFreshHistory(packageId)
                                : getSharedPackageHistory(packageId, () => fetchFreshHistory(packageId)),
                            {
                                log: message => rfLog(message),
                                forceHistory: options.forceHistory === true
                            }
                        );
                    } catch (error) {
                        rfWarn(`[ZONE] ${route.routeId} refresh failed during ${reason}.`, error);
                    }
                }
            }

            try {
                const workerCount = Math.min(RF_ZONE_BACKGROUND_CONCURRENCY, representatives.length);
                await Promise.all(Array.from({ length: workerCount }, () => worker()));
                injectStageZoneLabels();
                return true;
            } finally {
                zoneRefreshInProgress = false;
            }
        }

        function discoverNotReadyRoutes() {
            const debugLines = [];
            const routes = [];
            const allTables = Array.from(document.querySelectorAll('table'));

            function debug(message, data) {
                const stamp = new Date().toLocaleTimeString();
                debugLines.push(`[${stamp}] ${message}`);
                rfLog(message, data);
            }

            debug(`Stage discovery started on ${window.location.href}`);
            debug(`Document readyState=${document.readyState}; body text length=${normalizeText(document.body?.innerText).length}.`);
            debug(`Body contains literal "Not Ready" ${((document.body?.innerText || '').match(/Not Ready/gi) || []).length} time(s).`);
            debug(`Found ${document.querySelectorAll('[data-expand-link]').length} data-expand-link element(s) in the iframe.`);
            debug(`Found ${allTables.length} total table(s) in the Stage iframe.`);

            const candidates = [];

            allTables.forEach((table, tableIndex) => {
                const headerRow = table.querySelector('thead tr');
                if (!headerRow) return;

                const headers = Array.from(headerRow.children).map(cell => normalizeText(cell.textContent));
                const lower = headers.map(text => text.toLowerCase());
                const routeIndex = lower.indexOf('route id');
                const statusIndex = lower.indexOf('status');
                const progressIndex = lower.indexOf('progress');
                const stageByIndex = lower.indexOf('stage by time');

                const rect = table.getBoundingClientRect();
                const visible = rect.width > 0 && rect.height > 0;

                debug(
                    `Table #${tableIndex + 1} header check: ${headers.join(' | ') || '(blank headers)'}. ` +
                    `visible=${visible}, size=${Math.round(rect.width)}x${Math.round(rect.height)}.`
                );

                if (routeIndex >= 0 && statusIndex >= 0 && progressIndex >= 0) {
                    const bodyRows = table.querySelectorAll('tbody tr').length;
                    candidates.push({
                        table,
                        tableIndex,
                        headers,
                        routeIndex,
                        statusIndex,
                        stageByIndex,
                        bodyRows,
                        visible,
                        width: Math.round(rect.width),
                        height: Math.round(rect.height)
                    });

                    debug(
                        `Candidate Stage table #${tableIndex + 1}: ${bodyRows} tbody row(s), ` +
                        `visible=${visible}, size=${Math.round(rect.width)}x${Math.round(rect.height)}. ` +
                        `Headers: ${headers.join(' | ')}`
                    );
                }
            });

            debug(`Found ${candidates.length} candidate Stage table(s).`);

            if (!candidates.length) {
                debug('No table contained the required Route ID + Status + Progress headers.');
                return {
                    routes: [],
                    debugLines,
                    totalTables: allTables.length,
                    candidateTables: 0
                };
            }

            for (const candidate of candidates) {
                const rows = Array.from(candidate.table.querySelectorAll('tbody tr'));
                debug(`Reading candidate table #${candidate.tableIndex + 1} (${rows.length} row(s)).`);

                rows.forEach((row, rowIndex) => {
                    const cells = Array.from(row.children);
                    const neededIndex = Math.max(candidate.routeIndex, candidate.statusIndex);

                    if (cells.length <= neededIndex) {
                        debug(
                            `Table #${candidate.tableIndex + 1} row ${rowIndex + 1}: SKIP — ` +
                            `only ${cells.length} cell(s); need index ${neededIndex}.`
                        );
                        return;
                    }

                    const routeCell = cells[candidate.routeIndex];
                    const statusCell = cells[candidate.statusIndex];
                    const status = normalizeText(statusCell?.textContent);
                    const stageBy = candidate.stageByIndex >= 0
                        ? normalizeText(cells[candidate.stageByIndex]?.textContent)
                        : '';

                    const guidElement = routeCell?.querySelector('[data-expand-link]') || row.querySelector('[data-expand-link]');
                    const guid = guidElement?.getAttribute('data-expand-link') || null;

                    const anchorTexts = Array.from(routeCell?.querySelectorAll('a') || [])
                        .map(anchor => normalizeText(anchor.textContent))
                        .filter(Boolean);

                    let routeId = anchorTexts.find(text => /^[A-Z0-9]{2,8}$/i.test(text)) || null;

                    if (!routeId) {
                        const routeCellText = normalizeText(routeCell?.textContent);
                        const token = routeCellText.split(/\s+/).find(part => /^[A-Z0-9]{2,8}$/i.test(part));
                        routeId = token || null;
                    }

                    const rowPreview = cells
                        .slice(0, 5)
                        .map(cell => normalizeText(cell.textContent))
                        .join(' | ');

                    debug(
                        `Table #${candidate.tableIndex + 1} row ${rowIndex + 1}: ` +
                        `route=${routeId || '(none)'}, status="${status || '(blank)'}", ` +
                        `stageBy="${stageBy || '(blank)'}", guid=${guid || '(none)'}. ` +
                        `Preview: ${rowPreview}`
                    );

                    if (status.toLowerCase() !== 'not ready') {
                        debug(
                            `Table #${candidate.tableIndex + 1} row ${rowIndex + 1}: ` +
                            `SKIP — status is not "Not Ready".`
                        );
                        return;
                    }

                    if (!routeId) {
                        debug(
                            `Table #${candidate.tableIndex + 1} row ${rowIndex + 1}: ` +
                            `REJECTED Not Ready row — could not determine Route ID.`
                        );
                        return;
                    }

                    if (!guid) {
                        debug(
                            `Table #${candidate.tableIndex + 1} row ${rowIndex + 1}: ` +
                            `REJECTED ${routeId} — no data-expand-link GUID was found.`
                        );
                        return;
                    }

                    routes.push({
                        routeId: routeId.toUpperCase(),
                        guid,
                        status,
                        stageBy,
                        sourceTable: candidate.tableIndex + 1,
                        sourceRow: rowIndex + 1
                    });

                    debug(
                        `ACCEPTED ${routeId.toUpperCase()} as a Not Ready route ` +
                        `(table #${candidate.tableIndex + 1}, row ${rowIndex + 1}).`
                    );
                });
            }

            const deduped = new Map();
            for (const route of routes) {
                const key = `${route.routeId}|${route.guid}`;
                if (!deduped.has(key)) deduped.set(key, route);
            }

            const finalRoutes = Array.from(deduped.values());
            debug(
                `Stage discovery finished: ${finalRoutes.length} unique Not Ready route(s): ` +
                `${finalRoutes.length ? finalRoutes.map(route => route.routeId).join(', ') : '(none)'}`
            );

            return {
                routes: finalRoutes,
                debugLines,
                totalTables: allTables.length,
                candidateTables: candidates.length
            };
        }

        function getStationCode() {
            let fromUrl = '';
            try { fromUrl = new URL(window.location.href).searchParams.get('stationCode') || ''; } catch (_) {}
            let fromSession = '';
            try { fromSession = sessionStorage.getItem('boson.nodeId') || ''; } catch (_) {}
            // The Stage iframe often has neither, so also use the URL hash and the code
            // the SCC parent page reported with the zone cache.
            return normalizeText(fromUrl || fromSession || inferCurrentStationCode() || rfParentStationCode || '').toUpperCase();
        }

        let rfApiRequestSequence = 0;
        const rfApiPending = new Map();

        window.addEventListener('message', function(event) {
            if (event.origin !== 'https://logistics.amazon.com') return;
            const data = event.data;
            if (!data || data.source !== RF_MESSAGE_SOURCE || data.type !== 'rf-api-response') return;

            const pending = rfApiPending.get(data.requestId);
            if (!pending) return;
            rfApiPending.delete(data.requestId);
            clearTimeout(pending.timer);

            if (data.ok) {
                rfDiag.apiOk += 1;
                if (data.keySource) rfDiag.keySource = data.keySource;
                pending.resolve(data.data);
            } else {
                rfDiag.apiFail += 1;
                rfDiag.lastError = String(data.error || 'SCC API request failed.').slice(0, 140);
                pending.reject(new Error(data.error || 'SCC API request failed.'));
            }
        });

        function apiProxyRequest(payload, timeoutMs = API_REQUEST_TIMEOUT_MS + 1500) {
            return new Promise((resolve, reject) => {
                if (!window.parent || window.parent === window) {
                    reject(new Error('Stage API relay requires the normal SCC parent page.'));
                    return;
                }

                const requestId = `rf-${Date.now()}-${++rfApiRequestSequence}`;
                const timer = setTimeout(() => {
                    rfApiPending.delete(requestId);
                    rfDiag.apiFail += 1;
                    rfDiag.lastError = 'No answer from the SCC page (relay timeout).';
                    reject(new Error(`No response from SCC API relay within ${Math.round(timeoutMs / 1000)} seconds.`));
                }, timeoutMs);

                rfApiPending.set(requestId, { resolve, reject, timer });
                let apiKeyHint = '';
                try { apiKeyHint = rfFindUsageKey().key || ''; } catch (_) {}
                window.parent.postMessage({
                    source: RF_MESSAGE_SOURCE,
                    type: 'rf-api-request',
                    requestId,
                    payload,
                    apiKeyHint
                }, 'https://logistics.amazon.com');
            });
        }

        function sleep(ms) {
            return new Promise(resolve => setTimeout(resolve, ms));
        }

        function formatApiDate(date = new Date()) {
            return `${date.getMonth() + 1}/${date.getDate()}/${date.getFullYear()}`;
        }

        function formatLocalTimestamp(timestamp) {
            const date = new Date(Number(timestamp));
            if (Number.isNaN(date.getTime())) return '';
            const pad = value => String(value).padStart(2, '0');
            return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
                `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
        }

        function formatStageByTime(timestamp) {
            const date = new Date(Number(timestamp));
            if (Number.isNaN(date.getTime())) return '';
            return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
        }

        function isNotReadyApiStatus(value) {
            const status = normalizeText(value).replace(/_/g, ' ').replace(/-/g, ' ').toLowerCase();
            return status === 'not ready' || status === 'notready';
        }

        function normalizeManifestRouteCode(value) {
            return normalizeText(value).toUpperCase();
        }

        function packageTypeMatchesFilter(routePackageType, packageTypeFilter) {
            const filter = normalizeManifestRouteCode(packageTypeFilter || 'BOTH');
            if (!filter || filter === 'BOTH') return true;
            return normalizeManifestRouteCode(routePackageType) === filter;
        }

        function routesFromStageApiResponse(data) {
            const rawRoutes = Array.isArray(data?.routes)
                ? data.routes
                : Array.isArray(data?.routeList)
                    ? data.routeList
                    : Array.isArray(data)
                        ? data
                        : [];

            return rawRoutes
                .filter(route => route && isNotReadyApiStatus(route.routeStatus ?? route.status ?? route.stageStatus))
                .map(route => {
                    const routeCode = normalizeText(route.routeCode || route.code || route.routeName || '');
                    const guid = normalizeText(route.routeId || route.id || route.guid || '');
                    const picklistStageBy = Array.isArray(route.picklists)
                        ? route.picklists.map(p => Number(p?.stageByTime || 0)).find(value => value > 0)
                        : 0;
                    const stageByTimestamp = picklistStageBy || Number(route.criticalPullTime || route.plannedDispatchTime || 0);

                    return {
                        routeId: routeCode,
                        guid,
                        stageBy: stageByTimestamp ? formatStageByTime(stageByTimestamp) : '',
                        apiRoute: route
                    };
                })
                .filter(route => route.routeId && route.guid);
        }

        function routeResultFromApi(data, route) {
            const routeData = data?.route || {};
            const containers = Array.isArray(data?.containers)
                ? data.containers
                : Array.isArray(routeData?.containers)
                    ? routeData.containers
                    : null;

            if (!containers) {
                throw new Error('Route API response did not contain a containers array.');
            }

            const packageRows = containers.filter(container => {
                const label = normalizeText(container?.label || container?.id || '').toUpperCase();
                return String(container?.containerType || '').toUpperCase() === 'PACKAGE' && /^TBA\d+$/.test(label);
            });

            const stowedPackages = [];
            const notStowedPackages = [];
            const allPackageIds = [];
            const exactZoneCounts = new Map();

            function addZoneCandidate(value) {
                const zone = normalizeSortZone(value);
                if (!zone) return;
                exactZoneCounts.set(zone, (exactZoneCounts.get(zone) || 0) + 1);
            }

            addZoneCandidate(routeData?.stagingLocation);
            if (Array.isArray(routeData?.stagingLocations)) routeData.stagingLocations.forEach(addZoneCandidate);

            for (const container of packageRows) {
                const packageId = normalizeText(container.label || container.id).toUpperCase();
                allPackageIds.push(packageId);
                addZoneCandidate(container?.stackingLocation);
                addZoneCandidate(container?.parentLocation);

                const states = Array.isArray(container.containerStates)
                    ? container.containerStates.map(state => String(state).toUpperCase())
                    : [];

                if (states.includes('STOWED')) stowedPackages.push(packageId);
                else notStowedPackages.push(packageId);
            }

            const sourceLocations = Array.from(new Set([
                ...(Array.isArray(routeData?.sourceLocation) ? routeData.sourceLocation : []),
                ...((Array.isArray(routeData?.picklists) ? routeData.picklists : []).flatMap(picklist => Array.isArray(picklist?.sourceLocation) ? picklist.sourceLocation : []))
            ].map(value => normalizeText(value).toUpperCase()).filter(Boolean)));

            let zoneCandidates = Array.from(exactZoneCounts.entries())
                .map(([zone, count]) => ({ zone, count }))
                .sort((a, b) => b.count - a.count || a.zone.localeCompare(b.zone));

            if (sourceLocations.length === 1) {
                const source = sourceLocations[0];
                const matching = zoneCandidates.filter(item => item.zone.startsWith(`${source}.`));
                if (matching.length) zoneCandidates = matching;
            }

            const zoneCandidate = zoneCandidates.length === 1 || (zoneCandidates[0] && zoneCandidates[0].count > (zoneCandidates[1]?.count || 0))
                ? zoneCandidates[0]?.zone || null
                : null;

            return {
                routeId: route.routeId,
                totalPackages: packageRows.length,
                stowedCount: stowedPackages.length,
                notStowedCount: notStowedPackages.length,
                unknownCount: 0,
                stowedPackages,
                notStowedPackages,
                allPackageIds,
                unknownPackages: [],
                reportedNotStowedValues: [notStowedPackages.length],
                packageTableCount: 1,
                tableHeaders: [['API containerStates']],
                sourceLocations,
                zoneCandidate,
                zoneCandidates,
                transport: 'api'
            };
        }

        function packageResultFromApi(detailData, historyData, packageId) {
            const packageData = detailData?.packageDetail?.packageData || detailData?.packageData || null;
            const currentStatus = normalizeText(packageData?.packageStatus || packageData?.status || '');
            if (!currentStatus) {
                throw new Error('Package Detail API response did not contain packageStatus.');
            }

            const shipInfo = packageData?.shipInfo || {};
            let manifestRouteCode = normalizeManifestRouteCode(
                shipInfo?.manifestRouteCode || packageData?.manifestRouteCode || detailData?.manifestRouteCode || ''
            );

            const history = Array.isArray(historyData?.packageHistory)
                ? historyData.packageHistory
                : Array.isArray(historyData?.history)
                    ? historyData.history
                    : null;

            // Shipment Info normally provides this directly. If it is absent and History was
            // already needed for this package, use the newest history event that carries it.
            if (!manifestRouteCode && history) {
                const historyManifestEvent = [...history]
                    .filter(event => normalizeManifestRouteCode(event?.manifestRouteCode))
                    .sort((a, b) => Number(b?.stateTime || b?.timestamp || 0) - Number(a?.stateTime || a?.timestamp || 0))[0];
                manifestRouteCode = normalizeManifestRouteCode(historyManifestEvent?.manifestRouteCode || '');
            }

            const common = {
                packageId,
                currentStatus,
                manifestRouteCode,
                shipMethod: normalizeText(shipInfo?.shipMethod || ''),
                shipOption: normalizeText(shipInfo?.shipOption || ''),
                transport: 'api'
            };

            const isInducted = currentStatus.toUpperCase() === 'INDUCTED';
            if (!isInducted) {
                return {
                    ...common,
                    isInducted: false,
                    historyTableFound: false,
                    historyEventCount: 0,
                    associateInductionCount: 0,
                    latestAssociateInduction: null
                };
            }

            if (!history) {
                throw new Error('Package History API response did not contain packageHistory.');
            }

            const associateInductions = history
                .filter(event => {
                    const state = normalizeText(event?.packageState || event?.currentStatus || '').toUpperCase();
                    const associate = normalizeText(event?.scanAssociate || event?.processedBy || '');
                    return state === 'INDUCTED' && /@amazon\.com$/i.test(associate) && Number(event?.stateTime || event?.timestamp) > 0;
                })
                .map(event => ({
                    timestamp: Number(event.stateTime || event.timestamp),
                    processedBy: normalizeText(event.scanAssociate || event.processedBy),
                    dateText: formatLocalTimestamp(Number(event.stateTime || event.timestamp))
                }))
                .sort((a, b) => b.timestamp - a.timestamp);

            return {
                ...common,
                isInducted: true,
                historyTableFound: true,
                historyEventCount: history.length,
                associateInductionCount: associateInductions.length,
                latestAssociateInduction: associateInductions[0] || null
            };
        }

        function buildRouteInnerPath(route, stationCode) {
            return [
                '',
                'routeDetail',
                'Stage',
                route.guid,
                'Not%20Ready',
                'NA',
                'NA',
                'NA',
                route.routeId,
                stationCode
            ].join('/');
        }

        function buildRouteManualUrl(route, stationCode) {
            const innerPath = buildRouteInnerPath(route, stationCode);
            return `https://logistics.amazon.com/station/dashboard/pick?shareableLink=${encodeURIComponent(innerPath)}&rfReadyRoute=1&rfReadyRetry=0`;
        }

        function escapeHtml(value) {
            return String(value ?? '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#039;');
        }

        function isCompletelyUnstowed(routeResult) {
            if (!routeResult) return false;
            const total = Number(routeResult.totalPackages || 0);
            const notStowed = Number(routeResult.notStowedCount || 0);
            return total > 0 && notStowed >= total;
        }

        function statusBadge(result) {
            const styles = {
                MATCH: 'background:#e7f4e4;color:#1d6b20;border:1px solid #9fc89c;',
                'NO MATCH': 'background:#f7f7f7;color:#555;border:1px solid #d5d9d9;',
                ERROR: 'background:#fff4e5;color:#8a5200;border:1px solid #e6bd7a;',
                SCANNING: 'background:#eef4fb;color:#315b7d;border:1px solid #b4c9dc;'
            };

            return `<span style="display:inline-block;padding:2px 6px;border-radius:10px;font-size:10px;font-weight:700;${styles[result.status] || styles.SCANNING}">${escapeHtml(result.status)}</span>`;
        }

        function renderFullScanResults(routeAnalyses, ageThresholdMinutes, maxMissing, packageTypeFilter = 'BOTH') {
            const matches = routeAnalyses.filter(item => item.status === 'MATCH');
            const noMatches = routeAnalyses.filter(item => item.status === 'NO MATCH');
            const errors = routeAnalyses.filter(item => item.status === 'ERROR');
            const detailPriority = { MATCH: 0, ERROR: 1, 'NO MATCH': 2 };
            const routeDetails = routeAnalyses
                .map((item, index) => ({ item, index }))
                .sort((a, b) =>
                    (detailPriority[a.item.status] ?? 3) - (detailPriority[b.item.status] ?? 3) ||
                    a.index - b.index
                )
                .map(entry => entry.item);

            function packageLine(item) {
                if (item.error) {
                    return `
                        <div style="margin-top:4px;padding:5px 6px;border-left:3px solid #e6bd7a;background:#fffaf2;">
                            <span style="font-family:monospace;font-weight:700;">${escapeHtml(item.packageId)}</span>
                            — <strong style="color:#8a5200;">ERROR</strong>: ${escapeHtml(item.error)}
                        </div>
                    `;
                }

                if (item.isInducted !== true) {
                    return `
                        <div style="margin-top:4px;padding:5px 6px;border-left:3px solid #d5d9d9;background:#fafafa;">
                            <span style="font-family:monospace;font-weight:700;">${escapeHtml(item.packageId)}</span>
                            — Status <strong>${escapeHtml(item.currentStatus || '?')}</strong>
                            — <span style="color:#555;font-weight:700;">NOT MISSING</span>
                        </div>
                    `;
                }

                if (!item.latestAssociateInduction) {
                    return `
                        <div style="margin-top:4px;padding:5px 6px;border-left:3px solid #e6bd7a;background:#fffaf2;">
                            <span style="font-family:monospace;font-weight:700;">${escapeHtml(item.packageId)}</span>
                            — <strong>INDUCTED</strong>
                            — <strong style="color:#8a5200;">AGE UNKNOWN</strong>
                        </div>
                    `;
                }

                const ageStyle = item.agePass ? 'color:#067d62;' : 'color:#b12704;';
                return `
                    <div style="margin-top:4px;padding:5px 6px;border-left:3px solid ${item.agePass ? '#7fbf8b' : '#d77a68'};background:#fafafa;">
                        <span style="font-family:monospace;font-weight:700;">${escapeHtml(item.packageId)}</span>
                        — <strong>INDUCTED</strong>
                        — ${escapeHtml(item.ageMinutes)}m
                        — <strong style="${ageStyle}">${item.agePass ? 'AGE PASS' : 'AGE FAIL'}</strong>
                        <br>
                        <span style="color:#666;">
                            ${escapeHtml(item.latestAssociateInduction.dateText)}
                            by ${escapeHtml(item.latestAssociateInduction.processedBy)}
                        </span>
                    </div>
                `;
            }

            function routeCard(item) {
                const routeResult = item.routeResult;
                const reported = routeResult && (routeResult.reportedNotStowedValues || []).length
                    ? routeResult.reportedNotStowedValues.join(' / ')
                    : '?';

                const border =
                    item.status === 'MATCH' ? '#8bc28f' :
                    item.status === 'ERROR' ? '#e6bd7a' :
                    '#d5d9d9';

                const bg =
                    item.status === 'MATCH' ? '#f6fbf5' :
                    item.status === 'ERROR' ? '#fffaf2' :
                    '#ffffff';

                let routeStats = '';
                if (routeResult) {
                    routeStats = `
                        <div style="margin-top:4px;color:#444;line-height:15px;">
                            Total: <strong>${routeResult.totalPackages}</strong>
                            &nbsp;|&nbsp; Stowed: <strong>${routeResult.stowedCount}</strong>
                            &nbsp;|&nbsp; Not stowed: <strong>${routeResult.notStowedCount}</strong>
                            &nbsp;|&nbsp; Verified missing: <strong>${item.verifiedMissingCount}</strong>
                            &nbsp;|&nbsp; Package Type: <strong>${escapeHtml(item.routePackageType || 'Unknown')}</strong>
                            &nbsp;|&nbsp; Amazon "Not Stowed": <strong>${escapeHtml(reported)}</strong>
                        </div>
                    `;
                }

                const checkedText = routeResult
                    ? `<div style="margin-top:3px;color:#666;">Checked ${item.packageAnalyses.length} of ${routeResult.notStowedCount} not-stowed package(s)${item.earlyStopped ? ' — stopped early once the route could no longer qualify' : ''}.</div>`
                    : '';

                let forceText = '';
                if (item.forceStatus) {
                    const forceColor = item.forceStatus === 'FORCED' ? '#067d62' : item.forceStatus === 'FORCE ERROR' ? '#b12704' : '#8a5200';
                    forceText = `<div style="margin-top:5px;color:${forceColor};font-weight:700;">${escapeHtml(item.forceStatus)}${item.forceMessage ? ` — ${escapeHtml(item.forceMessage)}` : ''}</div>`;
                }

                return `
                    <div style="margin-top:7px;padding:8px;border:1px solid ${border};border-radius:3px;background:${bg};">
                        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
                            <strong style="font-size:12px;">${escapeHtml(routeLabelWithZone(item.routeId, stageZoneCache))}</strong>
                            ${statusBadge(item)}
                        </div>
                        ${routeStats}
                        <div style="margin-top:4px;font-weight:600;">${escapeHtml(item.reason)}</div>
                        ${checkedText}
                        ${forceText}
                        ${item.packageAnalyses.map(packageLine).join('')}
                        ${item.error ? `<div style="margin-top:4px;color:#8a5200;">${escapeHtml(item.error)}</div>` : ''}
                    </div>
                `;
            }

            return `
                <div style="margin-top:7px;padding:10px;border:1px solid #d5d9d9;border-radius:3px;background:#f7f7f7;line-height:18px;">
                    <strong>Full scan results</strong><br>
                    Criteria: verified missing packages <strong>1–${maxMissing}</strong>,
                    every verified missing package age <strong>≥ ${ageThresholdMinutes}m</strong>,
                    and Package Type <strong>${escapeHtml(packageTypeFilter)}</strong>.<br><br>
                    MATCH: <strong>${matches.length}</strong>
                    &nbsp;|&nbsp; NO MATCH: <strong>${noMatches.length}</strong>
                    &nbsp;|&nbsp; ERROR: <strong>${errors.length}</strong>
                    ${matches.length ? `<br><br>Qualifying routes: <strong>${matches.map(item => escapeHtml(routeLabelWithZone(item.routeId, stageZoneCache))).join(', ')}</strong>` : ''}
                </div>
                <details id="rfRouteDetailsPanel" style="margin-top:8px;border:1px solid #d5d9d9;border-radius:3px;background:#fff;">
                    <summary style="cursor:pointer;padding:7px 9px;font-size:11px;font-weight:700;color:#232f3e;background:#f7f7f7;">
                        Route details (${routeAnalyses.length})
                    </summary>
                    <div style="padding:0 8px 8px;">
                        ${routeDetails.map(routeCard).join('')}
                    </div>
                </details>
            `;
        }

        function injectRouteForcerPanel() {
            const existingPanel = document.getElementById('routeForcerContainer');
            if (existingPanel) {
                if (existingPanel.dataset.rfBuild === 'api-5.22.7') return;
                try { existingPanel.remove(); } catch (_) {}
            }

            const insertionPoint = findInsertionPoint();
            if (!insertionPoint) return;

            const { commonAncestor, metricsBranch } = insertionPoint;

            const wrapper = document.createElement('div');
            wrapper.id = 'routeForcerContainer';
            wrapper.dataset.rfBuild = 'api-5.22.7';
            wrapper.style.cssText = `
                box-sizing: border-box;
                width: auto;
                min-width: 0;
                max-width: none;
                flex: 0 0 auto;
                align-self: flex-start;
                border: 1px solid #d5d9d9;
                border-radius: 3px;
                background: #ffffff;
                font-family: inherit;
                color: #0f1111;
                overflow: hidden;
                margin-top: 0;
                margin-bottom: 12px;
            `;
            if (!routeForcerVisible) wrapper.style.display = 'none';

            const header = document.createElement('div');
            header.id = 'routeForcerHeader';
            header.style.cssText = `
                height: 30px;
                box-sizing: border-box;
                padding: 0 10px;
                display: flex;
                align-items: center;
                justify-content: space-between;
                background-color: #f3f3f3;
                border-bottom: 1px solid transparent;
                cursor: pointer;
                font-size: 12px;
                font-weight: 700;
                color: #232f3e;
                user-select: none;
            `;

            header.innerHTML = `
                <span style="display:flex;align-items:center;min-width:0;">
                    <span style="display:flex;align-items:center;gap:7px;white-space:nowrap;">
                        <span style="font-size:13px;">↕</span>
                        <span id="routeForcerTitle">Route Forcer</span>
                    </span>
                    <span style="display:flex;align-items:center;gap:6px;margin-left:18px;">
                        <button id="rfHeaderQuickScanBtn" type="button" title="Run a scan now using the currently selected Package Age, Missing Packages, and Package Type settings." style="height:22px;padding:0 8px;border:1px solid #879596;border-radius:3px;background:#fff;color:#232f3e;font-family:inherit;font-size:11px;font-weight:600;line-height:20px;cursor:pointer;box-sizing:border-box;white-space:nowrap;">Quick Scan</button>
                        <button id="rfHeaderZoneRefreshBtn" type="button" title="Force a fresh check of current route-prefix sort-zone mappings." style="height:22px;padding:0 8px;border:1px solid #879596;border-radius:3px;background:#fff;color:#232f3e;font-family:inherit;font-size:11px;font-weight:600;line-height:20px;cursor:pointer;box-sizing:border-box;white-space:nowrap;">Zone ↻</button>
                        <span id="rfDiagText" style="font-size:10px;font-weight:400;color:#6b7280;white-space:nowrap;"></span>
                    </span>
                </span>
                <span id="routeForcerArrow" style="font-size:10px;color:#5f6368;transition:transform 0.2s ease;">▼</span>
            `;

            const content = document.createElement('div');
            content.id = 'routeForcerContent';
            content.style.cssText = `
                display: none;
                padding: 10px 12px;
                background-color: #ffffff;
                border-top: 1px solid #d5d9d9;
                box-sizing: border-box;
                font-size: 11px;
            `;

            content.innerHTML = `
                <div style="display:flex;align-items:flex-end;gap:12px;flex-wrap:wrap;">
                    <div style="display:flex;flex-direction:column;gap:4px;min-width:108px;">
                        <label for="rfPackageAge" style="font-size:11px;line-height:15px;font-weight:600;color:#333;">
                            Package Age ≥
                        </label>
                        <select id="rfPackageAge" style="height:28px;min-width:108px;padding:0 6px;border:1px solid #879596;border-radius:3px;background:#fff;color:#111;font-family:inherit;font-size:12px;box-sizing:border-box;">
                            <option value="5">5 Minutes</option>
                            <option value="10">10 Minutes</option>
                            <option value="15">15 Minutes</option>
                            <option value="20" selected>20 Minutes</option>
                            <option value="25">25 Minutes</option>
                            <option value="30">30 Minutes</option>
                            <option value="35">35 Minutes</option>
                            <option value="40">40 Minutes</option>
                            <option value="45">45 Minutes</option>
                            <option value="50">50 Minutes</option>
                            <option value="55">55 Minutes</option>
                            <option value="60">60 Minutes</option>
                        </select>
                    </div>

                    <div style="display:flex;flex-direction:column;gap:4px;min-width:118px;">
                        <label for="rfMissingPkg" style="font-size:11px;line-height:15px;font-weight:600;color:#333;">
                            Missing Packages ≤
                        </label>
                        <select id="rfMissingPkg" style="height:28px;min-width:118px;padding:0 6px;border:1px solid #879596;border-radius:3px;background:#fff;color:#111;font-family:inherit;font-size:12px;box-sizing:border-box;">
                            <option value="1">1</option>
                            <option value="2" selected>2</option>
                            <option value="3">3</option>
                            <option value="4">4</option>
                            <option value="5">5</option>
                            <option value="6">6</option>
                            <option value="7">7</option>
                            <option value="8">8</option>
                            <option value="9">9</option>
                            <option value="10">10</option>
                        </select>
                    </div>

                    <div style="display:flex;flex-direction:column;gap:4px;min-width:148px;">
                        <label for="rfPackageType" style="font-size:11px;line-height:15px;font-weight:600;color:#333;">
                            Package Type
                        </label>
                        <select id="rfPackageType" style="height:28px;min-width:148px;padding:0 6px;border:1px solid #879596;border-radius:3px;background:#fff;color:#111;font-family:inherit;font-size:12px;box-sizing:border-box;">
                            <option value="CYCLE_RUSH_RAPID">CYCLE_RUSH_RAPID</option>
                            <option value="CYCLE_1">CYCLE_1</option>
                            <option value="BOTH" selected>BOTH</option>
                        </select>
                    </div>

                    <button id="rfCheckRouteBtn" type="button" style="height:28px;padding:0 12px;border:1px solid #879596;border-radius:3px;background:#fff;color:#111;font-family:inherit;font-size:12px;font-weight:600;cursor:pointer;box-sizing:border-box;">
                        Scan All Not Ready Routes (API)
                    </button>

                    <button id="rfOpenReadyBtn" type="button" disabled style="height:28px;padding:0 12px;border:1px solid #b8b8b8;border-radius:3px;background:#f7f7f7;color:#888;font-family:inherit;font-size:12px;font-weight:600;cursor:default;box-sizing:border-box;">
                        Open Ready Routes (0)
                    </button>

                    <button id="rfForceReadyBtn" type="button" disabled title="Force Assign qualifying routes after a fresh API revalidation." style="height:28px;padding:0 12px;border:1px solid #b8b8b8;border-radius:3px;background:#f7f7f7;color:#888;font-family:inherit;font-size:12px;font-weight:600;cursor:default;box-sizing:border-box;">
                        Force Ready Routes (0)
                    </button>

                    <label title="When checked before scanning, qualifying routes are freshly revalidated and Force Assigned automatically after the scan. Unchecked by default." style="height:28px;display:flex;align-items:center;gap:6px;padding:0 8px;border:1px solid #d5d9d9;border-radius:3px;background:#fff;color:#333;font-size:11px;font-weight:600;box-sizing:border-box;cursor:pointer;">
                        <input id="rfAutoForce" type="checkbox" style="margin:0;" />
                        Auto Force
                    </label>

                    <button id="rfClearResultsBtn" type="button" style="height:28px;padding:0 12px;border:1px solid #879596;border-radius:3px;background:#fff;color:#111;font-family:inherit;font-size:12px;font-weight:600;cursor:pointer;box-sizing:border-box;">
                        Clear Results
                    </button>

                    <div style="display:flex;align-items:center;gap:4px;">
                        <button id="rfFontMinusBtn" type="button" title="Decrease Route Forcer text size" aria-label="Decrease Route Forcer text size" style="height:28px;min-width:34px;padding:0 8px;border:1px solid #879596;border-radius:3px;background:#fff;color:#111;font-family:inherit;font-size:12px;font-weight:700;cursor:pointer;box-sizing:border-box;">A−</button>
                        <button id="rfFontPlusBtn" type="button" title="Increase Route Forcer text size" aria-label="Increase Route Forcer text size" style="height:28px;min-width:34px;padding:0 8px;border:1px solid #879596;border-radius:3px;background:#fff;color:#111;font-family:inherit;font-size:12px;font-weight:700;cursor:pointer;box-sizing:border-box;">A+</button>
                    </div>
                </div>

                <div style="margin-top:9px;padding-top:7px;border-top:1px solid #eeeeee;color:#5f6b72;font-size:10px;line-height:14px;">
                    Configure Package Age, Missing Packages, and Package Type; scan Not Ready routes; review matches; and optionally Force Assign qualifying routes. Fully unstowed routes are excluded.
                </div>

                <style>
                    @keyframes rfScanStatusPulse {
                        0%, 100% { opacity: 1; }
                        50% { opacity: 0.48; }
                    }
                </style>
                <div id="rfScanStatus" role="status" aria-live="polite" style="display:none;margin-top:9px;padding:7px 9px;text-align:center;border-radius:3px;font-size:12px;font-weight:700;line-height:16px;"></div>
                <div id="rfScanSummary" style="display:none;margin-top:7px;padding:7px 8px;background:#f7f7f7;border:1px solid #e5e5e5;border-radius:3px;font-size:11px;line-height:15px;"></div>
                <div id="rfForceProgress" style="display:none;margin-top:9px;padding:8px 9px;background:#eef4fb;border:1px solid #b4c9dc;border-radius:3px;font-size:11px;line-height:16px;"></div>
                <div id="rfScanResults" style="display:none;margin-top:2px;"></div>

                <details id="rfDebugPanel" style="display:none;margin-top:8px;border:1px solid #d5d9d9;border-radius:3px;background:#fff;">
                    <summary style="cursor:pointer;padding:6px 8px;font-size:11px;font-weight:700;color:#232f3e;background:#f7f7f7;">
                        Full Scanner Log
                    </summary>
                    <pre id="rfDebugLog" style="margin:0;padding:8px;max-height:360px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:monospace;font-size:10px;line-height:14px;color:#333;"></pre>
                </details>
            `;

            wrapper.appendChild(header);
            wrapper.appendChild(content);
            commonAncestor.insertBefore(wrapper, metricsBranch);

            function findStageAlignmentTarget() {
                const selectValues = Array.from(document.querySelectorAll('[mdn-select-value]'));
                const stageByValue = selectValues.find(el => normalizeText(el.textContent) === 'Stage by time');

                if (stageByValue) {
                    const viewportWidth = document.documentElement.clientWidth || window.innerWidth || 0;
                    let node = stageByValue.parentElement;
                    let bestSemanticCandidate = null;
                    let bestPaintedCandidate = null;

                    while (node && node !== document.body && node !== document.documentElement) {
                        const rect = node.getBoundingClientRect();
                        if (rect.width > 0 && rect.height > 0) {
                            const values = Array.from(node.querySelectorAll('[mdn-select-value]'))
                                .map(el => normalizeText(el.textContent));

                            const expectedLabels = ['Stage by time', 'Driver Type', 'Cluster', 'Location Type'];
                            const matchedLabels = expectedLabels.filter(label => values.includes(label)).length;

                            if (matchedLabels >= 3 && (!viewportWidth || rect.width >= viewportWidth * 0.5)) {
                                bestSemanticCandidate = node;

                                const style = window.getComputedStyle(node);
                                const bg = style.backgroundColor;
                                const hasPaintedBackground =
                                    bg &&
                                    bg !== 'transparent' &&
                                    bg !== 'rgba(0, 0, 0, 0)' &&
                                    bg !== 'rgb(255, 255, 255)' &&
                                    bg !== 'rgba(255, 255, 255, 1)';

                                if (hasPaintedBackground && rect.height <= 120) {
                                    bestPaintedCandidate = node;
                                    break;
                                }
                            }
                        }
                        node = node.parentElement;
                    }

                    if (bestPaintedCandidate) return bestPaintedCandidate;
                    if (bestSemanticCandidate) return bestSemanticCandidate;
                }

                for (const table of Array.from(document.querySelectorAll('table'))) {
                    const rect = table.getBoundingClientRect();
                    if (rect.width <= 0 || rect.height <= 0) continue;

                    const headerText = normalizeText(
                        Array.from(table.querySelectorAll('thead th'))
                            .map(th => normalizeText(th.textContent))
                            .join(' | ')
                    );

                    if (
                        headerText.includes('Stage by time') &&
                        headerText.includes('Route ID') &&
                        headerText.includes('Status') &&
                        headerText.includes('Progress')
                    ) {
                        return table;
                    }
                }

                return commonAncestor;
            }

            function syncRouteForcerSize() {
                if (!wrapper.isConnected || !commonAncestor.isConnected) return;

                const target = findStageAlignmentTarget();
                const targetRect = target.getBoundingClientRect();
                const parentRect = commonAncestor.getBoundingClientRect();
                if (targetRect.width <= 0 || parentRect.width <= 0) return;

                const width = Math.round(targetRect.width);
                const left = Math.max(0, Math.round(targetRect.left - parentRect.left));

                wrapper.style.width = `${width}px`;
                wrapper.style.minWidth = '0';
                wrapper.style.maxWidth = 'none';
                wrapper.style.flex = '0 0 auto';
                wrapper.style.alignSelf = 'flex-start';
                wrapper.style.marginLeft = `${left}px`;
                wrapper.style.marginRight = '0';
            }

            syncRouteForcerSize();

            if (typeof ResizeObserver !== 'undefined') {
                const resizeObserver = new ResizeObserver(syncRouteForcerSize);
                resizeObserver.observe(commonAncestor);
                resizeObserver.observe(document.documentElement);

                const initialTarget = findStageAlignmentTarget();
                if (initialTarget && initialTarget !== commonAncestor) {
                    resizeObserver.observe(initialTarget);
                }
            }

            if (window.__rfStageWidthSyncTimer) {
                clearInterval(window.__rfStageWidthSyncTimer);
            }
            window.__rfStageWidthSyncTimer = setInterval(() => {
                if (!wrapper.isConnected) {
                    clearInterval(window.__rfStageWidthSyncTimer);
                    window.__rfStageWidthSyncTimer = null;
                    return;
                }
                syncRouteForcerSize();
            }, 1000);

            window.addEventListener('resize', syncRouteForcerSize);

            header.addEventListener('mouseenter', function() {
                header.style.backgroundColor = '#e9e9e9';
            });

            header.addEventListener('mouseleave', function() {
                header.style.backgroundColor = '#f3f3f3';
            });

            header.addEventListener('click', function() {
                const isHidden = content.style.display === 'none';
                content.style.display = isHidden ? 'block' : 'none';
                header.style.borderBottomColor = isHidden ? '#d5d9d9' : 'transparent';

                const arrow = document.getElementById('routeForcerArrow');
                if (arrow) arrow.style.transform = isHidden ? 'rotate(180deg)' : 'rotate(0deg)';
            });

            const checkButton = document.getElementById('rfCheckRouteBtn');
            const quickScanButton = document.getElementById('rfHeaderQuickScanBtn');
            const zoneRefreshButton = document.getElementById('rfHeaderZoneRefreshBtn');
            const openReadyButton = document.getElementById('rfOpenReadyBtn');
            const forceReadyButton = document.getElementById('rfForceReadyBtn');
            const autoForceCheckbox = document.getElementById('rfAutoForce');
            const clearResultsButton = document.getElementById('rfClearResultsBtn');
            const packageAgeSelect = document.getElementById('rfPackageAge');
            const missingSelect = document.getElementById('rfMissingPkg');
            const packageTypeSelect = document.getElementById('rfPackageType');

            // Persist only the three scan criteria. Auto Force is deliberately excluded
            // and is reset to unchecked every time the Route Forcer UI is created.
            const allowedPackageAges = new Set(Array.from({ length: 12 }, (_, index) => String((index + 1) * 5)));
            const allowedMissingPackageCounts = new Set(Array.from({ length: 10 }, (_, index) => String(index + 1)));
            const allowedPackageTypes = new Set(['CYCLE_RUSH_RAPID', 'CYCLE_1', 'BOTH']);

            function loadPersistentScanSettings() {
                let saved = null;
                try {
                    saved = JSON.parse(localStorage.getItem(RF_SCAN_SETTINGS_PREF_KEY) || 'null');
                } catch (_) {}

                if (saved && typeof saved === 'object') {
                    const age = String(saved.packageAge ?? '');
                    const missing = String(saved.missingPackages ?? '');
                    const packageType = String(saved.packageType ?? '');

                    if (allowedPackageAges.has(age)) packageAgeSelect.value = age;
                    if (allowedMissingPackageCounts.has(missing)) missingSelect.value = missing;
                    if (allowedPackageTypes.has(packageType)) packageTypeSelect.value = packageType;
                }

                // Safety invariant: Auto Force must always start OFF and is never persisted.
                autoForceCheckbox.checked = false;
            }

            function savePersistentScanSettings() {
                const settings = {
                    packageAge: allowedPackageAges.has(String(packageAgeSelect.value)) ? String(packageAgeSelect.value) : '20',
                    missingPackages: allowedMissingPackageCounts.has(String(missingSelect.value)) ? String(missingSelect.value) : '2',
                    packageType: allowedPackageTypes.has(String(packageTypeSelect.value)) ? String(packageTypeSelect.value) : 'BOTH'
                };
                try {
                    localStorage.setItem(RF_SCAN_SETTINGS_PREF_KEY, JSON.stringify(settings));
                } catch (_) {}
            }

            loadPersistentScanSettings();
            packageAgeSelect.addEventListener('change', savePersistentScanSettings);
            missingSelect.addEventListener('change', savePersistentScanSettings);
            packageTypeSelect.addEventListener('change', savePersistentScanSettings);

            const scanStatus = document.getElementById('rfScanStatus');
            const summary = document.getElementById('rfScanSummary');
            const resultsBox = document.getElementById('rfScanResults');
            const debugPanel = document.getElementById('rfDebugPanel');
            const debugLog = document.getElementById('rfDebugLog');
            const forceProgress = document.getElementById('rfForceProgress');
            const fontMinusButton = document.getElementById('rfFontMinusBtn');
            const fontPlusButton = document.getElementById('rfFontPlusBtn');
            const title = document.getElementById('routeForcerTitle');

            let routeForcerFontScale = 1.10;
            const ROUTE_FORCER_FONT_MIN = 0.90;
            const ROUTE_FORCER_FONT_MAX = 1.40;

            function applyRouteForcerFontScale(root = wrapper) {
                const elements = [root, ...Array.from(root.querySelectorAll ? root.querySelectorAll('*') : [])];
                for (const el of elements) {
                    if (!(el instanceof HTMLElement)) continue;
                    if (!el.dataset.rfBaseFontPx) {
                        const inlineSize = normalizeText(el.style.fontSize);
                        const match = inlineSize.match(/^([0-9.]+)px$/i);
                        if (match) el.dataset.rfBaseFontPx = match[1];
                    }
                    const base = Number(el.dataset.rfBaseFontPx || 0);
                    if (base > 0) el.style.fontSize = `${(base * routeForcerFontScale).toFixed(1)}px`;
                }
            }

            function setRouteForcerFontScale(value) {
                routeForcerFontScale = Math.max(ROUTE_FORCER_FONT_MIN, Math.min(ROUTE_FORCER_FONT_MAX, Math.round(value * 100) / 100));
                applyRouteForcerFontScale();
                fontMinusButton.disabled = routeForcerFontScale <= ROUTE_FORCER_FONT_MIN;
                fontPlusButton.disabled = routeForcerFontScale >= ROUTE_FORCER_FONT_MAX;
                fontMinusButton.title = `Decrease Route Forcer text size (current ${Math.round(routeForcerFontScale * 100)}%)`;
                fontPlusButton.title = `Increase Route Forcer text size (current ${Math.round(routeForcerFontScale * 100)}%)`;
            }

            fontMinusButton.addEventListener('click', () => setRouteForcerFontScale(routeForcerFontScale - 0.10));
            fontPlusButton.addEventListener('click', () => setRouteForcerFontScale(routeForcerFontScale + 0.10));

            const routeForcerFontObserver = new MutationObserver(mutations => {
                for (const mutation of mutations) {
                    for (const node of mutation.addedNodes) {
                        if (node instanceof HTMLElement) applyRouteForcerFontScale(node);
                    }
                }
            });
            routeForcerFontObserver.observe(wrapper, { childList: true, subtree: true });
            setRouteForcerFontScale(routeForcerFontScale);

            let forceInProgress = false;
            let latestForceContext = null;

            refreshRouteForcerZoneDisplay = () => {
                if (!latestForceContext?.routeAnalyses || !resultsBox?.isConnected) return;
                resultsBox.innerHTML = renderFullScanResults(
                    latestForceContext.routeAnalyses.filter(Boolean),
                    latestForceContext.ageThresholdMinutes,
                    latestForceContext.maxMissing
                );
            };

            function setScanStatus(state, message = '') {
                if (!scanStatus) return;

                if (state === 'hidden') {
                    scanStatus.textContent = '';
                    scanStatus.style.display = 'none';
                    scanStatus.style.animation = 'none';
                    return;
                }

                scanStatus.style.display = 'block';
                scanStatus.style.border = '1px solid transparent';

                if (state === 'scanning' || state === 'forcing') {
                    scanStatus.textContent = message || (state === 'forcing' ? 'Forcing routes…' : 'Scanning all routes…');
                    scanStatus.style.color = '#8a6d00';
                    scanStatus.style.background = '#fff8d6';
                    scanStatus.style.borderColor = '#e7cf70';
                    scanStatus.style.animation = 'rfScanStatusPulse 1.6s ease-in-out infinite';
                } else if (state === 'complete' || state === 'forceComplete') {
                    scanStatus.textContent = message || (state === 'forceComplete' ? 'Forcing complete' : 'Scanning complete');
                    scanStatus.style.color = '#067d62';
                    scanStatus.style.background = '#e7f4e4';
                    scanStatus.style.borderColor = '#9fc89c';
                    scanStatus.style.animation = 'none';
                } else {
                    scanStatus.textContent = message || (state === 'forceError' ? 'Forcing complete with errors' : 'Scanning stopped');
                    scanStatus.style.color = '#b12704';
                    scanStatus.style.background = '#fff1ef';
                    scanStatus.style.borderColor = '#e0a59a';
                    scanStatus.style.animation = 'none';
                }
            }

            function setHeaderButtonVisual(button, enabled, text) {
                if (!button) return;
                button.disabled = !enabled;
                if (text) button.textContent = text;
                button.style.cursor = enabled ? 'pointer' : 'default';
                button.style.backgroundColor = enabled ? '#ffffff' : '#f7f7f7';
                button.style.color = enabled ? '#232f3e' : '#888';
            }

            function resetHeaderActionButtons() {
                setHeaderButtonVisual(quickScanButton, !scanInProgress && !forceInProgress, 'Quick Scan');
                setHeaderButtonVisual(
                    zoneRefreshButton,
                    !scanInProgress && !forceInProgress,
                    'Zone ↻'
                );
            }

            quickScanButton.addEventListener('click', function(event) {
                event.preventDefault();
                event.stopPropagation();
                if (scanInProgress || forceInProgress || checkButton.disabled) return;
                quickScanButton.title = `Quick scan using Package Age ≥ ${packageAgeSelect.value}m, Missing Packages ≤ ${missingSelect.value}, and Package Type ${packageTypeSelect.value}.`;
                checkButton.click();
            });

            zoneRefreshButton.addEventListener('click', async function(event) {
                event.preventDefault();
                event.stopPropagation();

                if (scanInProgress || forceInProgress || sharedForceInProgress || zoneRefreshInProgress) {
                    setHeaderButtonVisual(zoneRefreshButton, false, 'Zone busy');
                    setTimeout(resetHeaderActionButtons, 1000);
                    return;
                }

                setHeaderButtonVisual(zoneRefreshButton, false, 'Zone …');
                try {
                    const refreshed = await refreshZoneMappingsFromStage('manual header refresh', {
                        waitForProgress: true,
                        forceHistory: true,
                        freshHistory: true
                    });
                    injectStageZoneLabels();
                    try { refreshRouteForcerZoneDisplay(); } catch (_) {}
                    setHeaderButtonVisual(zoneRefreshButton, false, refreshed ? 'Zone ✓' : 'Zone busy');
                } catch (error) {
                    rfWarn('[ZONE] Manual zone refresh failed.', error);
                    setHeaderButtonVisual(zoneRefreshButton, false, 'Zone !');
                } finally {
                    setTimeout(resetHeaderActionButtons, 1400);
                }
            });

            for (const actionButton of [quickScanButton, zoneRefreshButton]) {
                actionButton.addEventListener('mouseenter', function() {
                    if (!actionButton.disabled) actionButton.style.backgroundColor = '#f3f3f3';
                });
                actionButton.addEventListener('mouseleave', function() {
                    if (!actionButton.disabled) actionButton.style.backgroundColor = '#ffffff';
                });
            }

            resetHeaderActionButtons();

            function appendDebug(message, data) {
                const stamp = new Date().toLocaleTimeString();
                const line = `[${stamp}] ${message}`;
                debugLog.textContent += (debugLog.textContent ? '\n' : '') + line;
                debugLog.scrollTop = debugLog.scrollHeight;
                rfLog(message, data);
            }

            checkButton.addEventListener('mouseenter', function() {
                if (!checkButton.disabled) checkButton.style.backgroundColor = '#f3f3f3';
            });

            checkButton.addEventListener('mouseleave', function() {
                checkButton.style.backgroundColor = '#ffffff';
            });

            openReadyButton.addEventListener('mouseenter', function() {
                if (!openReadyButton.disabled) openReadyButton.style.backgroundColor = '#f3f3f3';
            });

            openReadyButton.addEventListener('mouseleave', function() {
                if (!openReadyButton.disabled) openReadyButton.style.backgroundColor = '#ffffff';
            });

            forceReadyButton.addEventListener('mouseenter', function() {
                if (!forceReadyButton.disabled) forceReadyButton.style.backgroundColor = '#f3f3f3';
            });

            forceReadyButton.addEventListener('mouseleave', function() {
                if (!forceReadyButton.disabled) forceReadyButton.style.backgroundColor = '#ffffff';
            });

            clearResultsButton.addEventListener('mouseenter', function() {
                if (!clearResultsButton.disabled) clearResultsButton.style.backgroundColor = '#f3f3f3';
            });

            clearResultsButton.addEventListener('mouseleave', function() {
                if (!clearResultsButton.disabled) clearResultsButton.style.backgroundColor = '#ffffff';
            });

            clearResultsButton.addEventListener('click', function() {
                if (scanInProgress || forceInProgress) return;

                lastQualifyingRoutes = [];
                latestForceContext = null;
                setScanStatus('hidden');
                summary.innerHTML = '';
                summary.style.display = 'none';
                resultsBox.innerHTML = '';
                resultsBox.style.display = 'none';
                forceProgress.innerHTML = '';
                forceProgress.style.display = 'none';
                debugLog.textContent = '';
                debugPanel.open = false;
                debugPanel.style.display = 'none';

                openReadyButton.disabled = true;
                openReadyButton.textContent = 'Open Ready Routes (0)';
                openReadyButton.style.cursor = 'default';
                openReadyButton.style.backgroundColor = '#f7f7f7';
                openReadyButton.style.color = '#888';

                forceReadyButton.disabled = true;
                forceReadyButton.textContent = 'Force Ready Routes (0)';
                forceReadyButton.style.cursor = 'default';
                forceReadyButton.style.backgroundColor = '#f7f7f7';
                forceReadyButton.style.color = '#888';

                title.textContent = 'Route Forcer';
                rfLog('Route Forcer results cleared by user.');
            });

            function setForceButtonState() {
                const remaining = lastQualifyingRoutes.filter(item => !item.forced).length;
                forceReadyButton.textContent = `Force Ready Routes (${remaining})`;
                const enabled = remaining > 0 && !scanInProgress && !forceInProgress && Boolean(latestForceContext);
                forceReadyButton.disabled = !enabled;
                forceReadyButton.style.cursor = enabled ? 'pointer' : 'default';
                forceReadyButton.style.backgroundColor = enabled ? '#ffffff' : '#f7f7f7';
                forceReadyButton.style.color = enabled ? '#111' : '#888';
            }

            function startForceProgress(candidates, mode) {
                forceProgress.style.display = 'block';
                forceProgress.innerHTML = `
                    <div style="font-weight:700;margin-bottom:5px;">Force progress</div>
                    <div id="rfForceProgressHeader" style="margin-bottom:5px;">${mode === 'auto' ? 'Auto Force' : 'Manual Force'} starting for ${candidates.length} route(s)…</div>
                    <div id="rfForceProgressRoutes">
                        ${candidates.map((item, index) => `
                            <div id="rfForceProgress_${escapeHtml(item.routeId)}" style="margin-top:3px;">
                                <strong>${index + 1}/${candidates.length} ${escapeHtml(item.routeId)}</strong> — Waiting…
                            </div>
                        `).join('')}
                    </div>
                `;
            }

            function updateForceProgress(routeId, message, state = 'working') {
                const row = document.getElementById(`rfForceProgress_${routeId}`);
                if (!row) return;
                const marker = state === 'success' ? '✓' : state === 'skipped' ? '⊘' : state === 'error' ? '⚠' : '…';
                const color = state === 'success' ? '#067d62' : state === 'skipped' ? '#8a5200' : state === 'error' ? '#b12704' : '#315b7d';
                const prefix = normalizeText(row.querySelector('strong')?.textContent || routeId);
                row.innerHTML = `<strong>${escapeHtml(prefix)}</strong> — <span style="color:${color};font-weight:${state === 'working' ? '600' : '700'};">${marker} ${escapeHtml(message)}</span>`;
            }

            function finishForceProgress(forced, skipped, failed) {
                const header = document.getElementById('rfForceProgressHeader');
                if (!header) return;
                header.innerHTML = `<strong>Complete:</strong> ${forced} forced &nbsp;|&nbsp; ${skipped} skipped &nbsp;|&nbsp; ${failed} error(s)`;
            }

            async function revalidateRouteForForce(item, onProgress = () => {}) {
                const context = latestForceContext;
                if (!context) throw new Error('No completed API scan context is available.');

                const { stationCode, ageThresholdMinutes, maxMissing, packageTypeFilter = 'BOTH', apiDate, callApiWithRetry, getRouteResult, getPackageResult } = context;

                onProgress('Refreshing current Stage status…');
                const stageData = await callApiWithRetry(
                    `${item.routeId} pre-force Stage check`,
                    {
                        resourcePath: `/apigw/route/station/${stationCode}`,
                        httpMethod: 'get',
                        processName: 'routeStaging',
                        requestParams: { date: [apiDate] }
                    },
                    data => Array.isArray(data?.routes) || Array.isArray(data?.routeList) || Array.isArray(data)
                );
                const liveRoutes = routesFromStageApiResponse(stageData);
                const liveRoute = liveRoutes.find(route => route.guid === item.route.guid || route.routeId === item.routeId);
                if (!liveRoute) {
                    return { qualifies: false, reason: 'Route is no longer currently Not Ready.' };
                }

                const routeForCheck = { ...item.route, ...liveRoute };
                onProgress('Loading current route package state…');
                const routeResult = await getRouteResult(routeForCheck);
                const notStowed = routeResult.notStowedPackages || [];
                if (!notStowed.length) {
                    return { qualifies: false, reason: 'No not-stowed packages remain.' };
                }
                if (isCompletelyUnstowed(routeResult)) {
                    return {
                        qualifies: false,
                        reason: `Route is completely unstowed (${routeResult.notStowedCount}/${routeResult.totalPackages} packages not stowed).`,
                        routeResult
                    };
                }

                let routePackageType = '';
                let verifiedMissing = 0;
                const checkedPackages = [];

                for (let packageIndex = 0; packageIndex < notStowed.length; packageIndex++) {
                    const packageId = notStowed[packageIndex];
                    onProgress(`Checking package ${packageIndex + 1}/${notStowed.length}: ${packageId}…`);
                    const pkg = await getPackageResult(packageId, item.routeId);
                    let ageMinutes = null;
                    let agePass = null;
                    if (pkg.latestAssociateInduction && Number.isFinite(pkg.latestAssociateInduction.timestamp)) {
                        ageMinutes = Math.max(0, Math.floor((Date.now() - pkg.latestAssociateInduction.timestamp) / 60000));
                        agePass = ageMinutes >= ageThresholdMinutes;
                    }
                    checkedPackages.push({ ...pkg, ageMinutes, agePass });

                    const pkgManifestRouteCode = normalizeManifestRouteCode(pkg.manifestRouteCode);
                    if (pkgManifestRouteCode) {
                        if (!routePackageType) {
                            routePackageType = pkgManifestRouteCode;
                            onProgress(`Package Type: ${routePackageType}.`);
                        } else if (routePackageType !== pkgManifestRouteCode) {
                            return {
                                qualifies: false,
                                reason: `Conflicting Manifest Route Codes were found (${routePackageType} and ${pkgManifestRouteCode}).`,
                                routeResult,
                                checkedPackages
                            };
                        }

                        if (!packageTypeMatchesFilter(routePackageType, packageTypeFilter)) {
                            return {
                                qualifies: false,
                                reason: `Package Type ${routePackageType} no longer matches selected ${packageTypeFilter}.`,
                                routeResult,
                                checkedPackages
                            };
                        }
                    }

                    if (!pkg.isInducted) continue;
                    verifiedMissing++;

                    if (!pkg.latestAssociateInduction || ageMinutes === null) {
                        return { qualifies: false, reason: `${packageId} is INDUCTED but its associate induction age is unknown.`, routeResult, checkedPackages };
                    }
                    if (!agePass) {
                        return { qualifies: false, reason: `${packageId} is only ${ageMinutes}m old; requires ≥ ${ageThresholdMinutes}m.`, routeResult, checkedPackages };
                    }
                    if (verifiedMissing > maxMissing) {
                        return { qualifies: false, reason: `Verified missing count exceeded maximum ${maxMissing}.`, routeResult, checkedPackages };
                    }
                }

                if (packageTypeFilter !== 'BOTH' && !routePackageType) {
                    return {
                        qualifies: false,
                        reason: `Could not determine Manifest Route Code required for Package Type ${packageTypeFilter}.`,
                        routeResult,
                        checkedPackages
                    };
                }

                if (verifiedMissing < 1) {
                    return { qualifies: false, reason: 'No currently not-stowed package has Status = INDUCTED.', routeResult, checkedPackages };
                }

                onProgress('Revalidation passed.');
                return {
                    qualifies: true,
                    reason: `${verifiedMissing} verified missing package(s), all ≥ ${ageThresholdMinutes}m, within maximum ${maxMissing}; Package Type ${routePackageType || 'not restricted (BOTH)'}.`,
                    verifiedMissing,
                    routePackageType,
                    routeResult,
                    checkedPackages,
                    route: routeForCheck
                };
            }

            async function sendForceAssign(item, liveRoute) {
                const context = latestForceContext;
                if (!context) throw new Error('No completed API scan context is available.');
                const routeGuid = normalizeText(liveRoute?.guid || item.route?.guid || '');
                if (!routeGuid) throw new Error('Route GUID is unavailable.');

                await apiProxyRequest({
                    resourcePath: '/apigw/execute-operation/',
                    httpMethod: 'post',
                    processName: 'routeStaging',
                    requestBody: {
                        stationCode: context.stationCode,
                        operationType: 'FORCE_ASSIGN',
                        requestAttributes: {
                            routeId: [routeGuid]
                        }
                    }
                });
            }

            async function forceQualifyingRoutes(mode = 'manual') {
                if (scanInProgress || forceInProgress || !latestForceContext) return;
                const candidates = lastQualifyingRoutes.filter(item => !item.forced);
                if (!candidates.length) return;

                if (mode === 'manual') {
                    const ok = window.confirm(
                        `Force Assign ${candidates.length} qualifying route(s)?\n\n` +
                        `Each route will be revalidated with the current SCC API data immediately before Force Assign.`
                    );
                    if (!ok) return;
                }

                forceInProgress = true;
                sharedForceInProgress = true;
                setScanStatus(
                    'forcing',
                    `Forcing ${candidates.length} route${candidates.length === 1 ? '' : 's'}…`
                );
                forceReadyButton.disabled = true;
                openReadyButton.disabled = true;
                clearResultsButton.disabled = true;
                autoForceCheckbox.disabled = true;
                checkButton.disabled = true;
                setHeaderButtonVisual(quickScanButton, false, 'Quick Scan');
                setHeaderButtonVisual(zoneRefreshButton, false, 'Zone ↻');
                title.textContent = mode === 'auto' ? 'Route Forcer — Auto Forcing' : 'Route Forcer — Forcing';

                const forced = [];
                const skipped = [];
                const failed = [];

                startForceProgress(candidates, mode);
                appendDebug(`[FORCE] ${mode === 'auto' ? 'AUTO FORCE' : 'MANUAL FORCE'} START — ${candidates.length} route(s): ${candidates.map(item => item.routeId).join(', ')}.`);

                for (const item of candidates) {
                    const analysis = item.analysis || null;
                    try {
                        appendDebug(`[FORCE] [${item.routeId}] Revalidating current Stage/route/package state before Force Assign.`);
                        updateForceProgress(item.routeId, 'Revalidating current Stage/route/package state…');
                        const validation = await revalidateRouteForForce(item, message => updateForceProgress(item.routeId, message));
                        if (!validation.qualifies) {
                            skipped.push({ item, reason: validation.reason });
                            if (analysis) {
                                analysis.forceStatus = 'FORCE SKIPPED';
                                analysis.forceMessage = validation.reason;
                            }
                            appendDebug(`[FORCE] [${item.routeId}] SKIPPED — ${validation.reason}`);
                            updateForceProgress(item.routeId, `Skipped: ${validation.reason}`, 'skipped');
                            if (latestForceContext?.routeAnalyses) {
                                resultsBox.innerHTML = renderFullScanResults(
                                    latestForceContext.routeAnalyses.filter(Boolean),
                                    latestForceContext.ageThresholdMinutes,
                                    latestForceContext.maxMissing
                                );
                            }
                            continue;
                        }

                        appendDebug(`[FORCE] [${item.routeId}] Revalidation PASS — ${validation.reason} Sending FORCE_ASSIGN.`);
                        updateForceProgress(item.routeId, 'Revalidation passed — sending Force Assign…');
                        await sendForceAssign(item, validation.route || item.route);
                        item.forced = true;
                        forced.push(item);
                        if (analysis) {
                            analysis.forceStatus = 'FORCED';
                            analysis.forceMessage = 'Force Assign API request succeeded.';
                        }
                        appendDebug(`[FORCE] [${item.routeId}] SUCCESS — Force Assign API request completed successfully.`);
                        updateForceProgress(item.routeId, 'Force Assign succeeded.', 'success');
                    } catch (error) {
                        failed.push({ item, reason: error.message });
                        if (analysis) {
                            analysis.forceStatus = 'FORCE ERROR';
                            analysis.forceMessage = error.message;
                        }
                        appendDebug(`[FORCE] [${item.routeId}] ERROR — ${error.message}`);
                        updateForceProgress(item.routeId, `Error: ${error.message}`, 'error');
                    }

                    if (latestForceContext?.routeAnalyses) {
                        resultsBox.innerHTML = renderFullScanResults(
                            latestForceContext.routeAnalyses.filter(Boolean),
                            latestForceContext.ageThresholdMinutes,
                            latestForceContext.maxMissing
                        );
                    }
                }

                const forcedNames = forced.map(entry => entry.routeId);
                const skippedNames = skipped.map(entry => entry.item.routeId);
                const failedNames = failed.map(entry => entry.item.routeId);

                appendDebug(
                    `[FORCE] COMPLETE — ${forced.length} forced; ${skipped.length} skipped after revalidation; ${failed.length} error(s).` +
                    (forcedNames.length ? ` Successfully forced: ${forcedNames.join(', ')}.` : '')
                );

                finishForceProgress(forced.length, skipped.length, failed.length);

                const forceCompletionMessage =
                    `Forcing complete — ${forced.length} forced` +
                    (skipped.length ? `, ${skipped.length} skipped` : '') +
                    (failed.length ? `, ${failed.length} error${failed.length === 1 ? '' : 's'}` : '');
                setScanStatus(failed.length ? 'forceError' : 'forceComplete', forceCompletionMessage);

                forceInProgress = false;
                sharedForceInProgress = false;
                checkButton.disabled = false;
                clearResultsButton.disabled = false;
                autoForceCheckbox.disabled = false;
                openReadyButton.disabled = lastQualifyingRoutes.length === 0;
                openReadyButton.style.cursor = lastQualifyingRoutes.length ? 'pointer' : 'default';
                openReadyButton.style.backgroundColor = lastQualifyingRoutes.length ? '#ffffff' : '#f7f7f7';
                openReadyButton.style.color = lastQualifyingRoutes.length ? '#111' : '#888';
                setForceButtonState();
                title.textContent = forced.length
                    ? `Route Forcer — Forced ${forced.length}`
                    : 'Route Forcer — Force Complete';
                resetHeaderActionButtons();
            }

            forceReadyButton.addEventListener('click', function() {
                forceQualifyingRoutes('manual');
            });

            openReadyButton.addEventListener('click', function() {
                if (openReadyButton.disabled || !lastQualifyingRoutes.length) return;

                appendDebug(
                    `Opening ${lastQualifyingRoutes.length} qualifying route(s) in new tabs with ` +
                    `${READY_ROUTE_TAB_STAGGER_MS}ms staggered navigation: ` +
                    `${lastQualifyingRoutes.map(item => item.routeId).join(', ')}.`
                );

                const tabSlots = [];
                for (const item of lastQualifyingRoutes) {
                    const tab = window.open('about:blank', '_blank');
                    if (!tab) continue;

                    tabSlots.push({ tab, item });

                    try {
                        tab.document.title = `Opening ${item.routeId}…`;
                        tab.document.body.innerHTML = `
                            <div style="font-family:Arial,sans-serif;padding:24px;color:#232f3e;">
                                Opening Route <strong>${escapeHtml(item.routeId)}</strong>…
                            </div>
                        `;
                    } catch (_) {}
                }

                tabSlots.forEach(({ tab, item }, index) => {
                    const url = buildRouteManualUrl(item.route, item.stationCode);
                    setTimeout(() => {
                        try {
                            if (!tab.closed) tab.location.href = url;
                        } catch (error) {
                            appendDebug(`[${item.routeId}] Could not navigate ready-route tab: ${error?.message || error}`);
                        }
                    }, index * READY_ROUTE_TAB_STAGGER_MS);
                });

                appendDebug(
                    `Ready-route tabs opened: ${tabSlots.length}/${lastQualifyingRoutes.length}. ` +
                    `Each marked tab will auto-refresh after ${Math.round(READY_ROUTE_TAB_TIMEOUT_MS / 1000)}s if Route Details does not fully load, ` +
                    `up to ${READY_ROUTE_TAB_MAX_REFRESHES} time(s).`
                );

                if (tabSlots.length < lastQualifyingRoutes.length) {
                    summary.innerHTML += ` <strong>Browser opened ${tabSlots.length}/${lastQualifyingRoutes.length} route tab(s).</strong> If some were blocked, allow pop-ups/tabs for this site and press Open Ready Routes again.`;
                }
            });

            checkButton.addEventListener('click', async function() {
                if (scanInProgress) return;

                debugPanel.style.display = 'block';
                debugPanel.open = false;
                setScanStatus('scanning');
                summary.style.display = 'block';
                resultsBox.style.display = 'block';
                debugLog.textContent = '';
                resultsBox.innerHTML = '';
                forceProgress.innerHTML = '';
                forceProgress.style.display = 'none';
                lastQualifyingRoutes = [];
                openReadyButton.disabled = true;
                openReadyButton.textContent = 'Open Ready Routes (0)';
                openReadyButton.style.cursor = 'default';
                openReadyButton.style.backgroundColor = '#f7f7f7';
                openReadyButton.style.color = '#888';
                forceReadyButton.disabled = true;
                forceReadyButton.textContent = 'Force Ready Routes (0)';
                forceReadyButton.style.cursor = 'default';
                forceReadyButton.style.backgroundColor = '#f7f7f7';
                forceReadyButton.style.color = '#888';
                latestForceContext = null;
                const autoForceRequested = autoForceCheckbox.checked;

                const stationCode = getStationCode();
                if (!stationCode) {
                    setScanStatus('stopped', 'Scanning stopped');
                    summary.innerHTML = '<strong>Stopped:</strong> Could not determine station code.';
                    appendDebug('STOP — station code could not be determined.');
                    return;
                }

                const ageThresholdMinutes = Number(packageAgeSelect.value) || 20;
                const maxMissing = Number(missingSelect.value) || 2;
                const packageTypeFilter = normalizeManifestRouteCode(packageTypeSelect?.value || 'BOTH') || 'BOTH';
                const apiDate = formatApiDate(new Date());

                scanInProgress = true;
                checkButton.disabled = true;
                setHeaderButtonVisual(quickScanButton, false, 'Scanning…');
                setHeaderButtonVisual(zoneRefreshButton, false, 'Zone ↻');
                clearResultsButton.disabled = true;
                autoForceCheckbox.disabled = true;
                clearResultsButton.style.cursor = 'default';
                clearResultsButton.style.backgroundColor = '#f7f7f7';
                clearResultsButton.style.color = '#888';
                checkButton.style.cursor = 'default';
                checkButton.textContent = 'Scanning...';
                title.textContent = 'Route Forcer — Scanning';

                async function callApiWithRetry(label, payload, validator = null) {
                    let lastError = null;

                    for (let attempt = 1; attempt <= API_MAX_ATTEMPTS; attempt++) {
                        const started = Date.now();
                        try {
                            const data = await apiProxyRequest(payload);
                            if (validator && !validator(data)) {
                                throw new Error('API response was incomplete or did not match the expected structure.');
                            }

                            const elapsed = Date.now() - started;
                            if (attempt > 1) {
                                appendDebug(`[API] ${label} succeeded on attempt ${attempt}/${API_MAX_ATTEMPTS} (${elapsed}ms).`);
                            }
                            return data;
                        } catch (error) {
                            lastError = error;
                            const elapsed = Date.now() - started;
                            if (attempt < API_MAX_ATTEMPTS) {
                                const delay = API_RETRY_BASE_DELAY_MS * attempt;
                                appendDebug(
                                    `[API] ${label} failed attempt ${attempt}/${API_MAX_ATTEMPTS} after ${elapsed}ms: ` +
                                    `${error.message} Retrying in ${delay}ms.`
                                );
                                await sleep(delay);
                            }
                        }
                    }

                    throw new Error(`${label} failed after ${API_MAX_ATTEMPTS} attempts: ${lastError?.message || 'unknown API error'}`);
                }

                let routes = [];
                let discoveryMode = 'API';

                try {
                    appendDebug(`[API] Stage discovery request — station=${stationCode}, date=${apiDate}.`);
                    const stageData = await callApiWithRetry(
                        'Stage route list',
                        {
                            resourcePath: `/apigw/route/station/${stationCode}`,
                            httpMethod: 'get',
                            processName: 'routeStaging',
                            requestParams: { date: [apiDate] }
                        },
                        data => Array.isArray(data?.routes) || Array.isArray(data?.routeList) || Array.isArray(data)
                    );

                    routes = routesFromStageApiResponse(stageData);
                    appendDebug(
                        `[API] Stage discovery found ${routes.length} Not Ready route(s): ` +
                        `${routes.length ? routes.map(route => route.routeId).join(', ') : '(none)'}.`
                    );

                    const visibleNotReady = ((document.body?.innerText || '').match(/Not Ready/gi) || []).length;
                    if (!routes.length && visibleNotReady > 0) {
                        throw new Error(`API returned zero Not Ready routes while Stage contains ${visibleNotReady} Not Ready label(s).`);
                    }
                } catch (error) {
                    discoveryMode = 'DOM fallback';
                    appendDebug(`[API] Stage discovery unavailable: ${error.message}`);
                    appendDebug('[API] Falling back to the proven Stage table discovery for route IDs/GUIDs only.');
                    const discovery = discoverNotReadyRoutes();
                    routes = discovery.routes;
                    for (const line of discovery.debugLines) {
                        debugLog.textContent += (debugLog.textContent ? '\n' : '') + line;
                    }
                }

                if (!routes.length) {
                    setScanStatus('complete', 'Scanning complete');
                    summary.innerHTML = '<strong>Stopped:</strong> No Not Ready routes are currently available.';
                    appendDebug('STOP — no Not Ready routes discovered.');
                    scanInProgress = false;
                    checkButton.disabled = false;
                    clearResultsButton.disabled = false;
                    autoForceCheckbox.disabled = false;
                    clearResultsButton.style.cursor = 'pointer';
                    clearResultsButton.style.backgroundColor = '#ffffff';
                    clearResultsButton.style.color = '#111';
                    checkButton.style.cursor = 'pointer';
                    checkButton.textContent = 'Scan All Not Ready Routes (API)';
                    title.textContent = 'Route Forcer';
                    resetHeaderActionButtons();
                    return;
                }

                appendDebug(`FULL API SCAN START — ${routes.length} Not Ready route(s): ${routes.map(route => route.routeId).join(', ')}.`);
                appendDebug(`Discovery: ${discoveryMode}. API route workers: ${Math.min(API_ROUTE_CONCURRENCY, routes.length)}.`);
                appendDebug(`Criteria: verified missing packages must be between 1 and ${maxMissing}; every verified missing package age >= ${ageThresholdMinutes} minute(s); Package Type=${packageTypeFilter}.`);
                appendDebug(`API retry policy: ${API_MAX_ATTEMPTS} attempts per request, ${Math.round(API_REQUEST_TIMEOUT_MS / 1000)}s request timeout.`);

                const routeAnalyses = new Array(routes.length);
                const scanStartedAt = Date.now();
                let nextRouteIndex = 0;
                let completedRoutes = 0;

                async function getRouteResult(route) {
                    const data = await callApiWithRetry(
                        `${route.routeId} Route Details`,
                        {
                            resourcePath: `/apigw/route/${route.guid}/stationCode/${stationCode}`,
                            httpMethod: 'get',
                            processName: 'routeStaging',
                            requestParams: { date: [apiDate] }
                        },
                        data => Array.isArray(data?.containers) || Array.isArray(data?.route?.containers)
                    );
                    return routeResultFromApi(data, route);
                }

                async function getPackageHistoryData(packageId) {
                    return getSharedPackageHistory(packageId, () => callApiWithRetry(
                        `${packageId} Package History`,
                        {
                            resourcePath: '/os/getPackageHistoryData',
                            httpMethod: 'post',
                            processName: 'oculus',
                            requestBody: {
                                packageId,
                                pageSize: 100,
                                pageToken: null,
                                startTime: null,
                                endTime: null
                            }
                        },
                        data => Array.isArray(data?.packageHistory) || Array.isArray(data?.history)
                    ));
                }

                async function getPackageResult(packageId, routeId = '') {
                    const detailData = await callApiWithRetry(
                        `${packageId} Package Detail`,
                        {
                            resourcePath: '/os/getPackageDetailData',
                            httpMethod: 'get',
                            processName: 'oculus',
                            requestParams: {
                                trackingId: [packageId],
                                nodeId: [stationCode]
                            }
                        },
                        data => Boolean(data?.packageDetail?.packageData?.packageStatus || data?.packageData?.packageStatus)
                    );

                    const packageData = detailData?.packageDetail?.packageData || detailData?.packageData || {};
                    const currentStatus = normalizeText(packageData.packageStatus || packageData.status || '');

                    if (currentStatus.toUpperCase() !== 'INDUCTED') {
                        return packageResultFromApi(detailData, null, packageId);
                    }

                    const historyData = await getPackageHistoryData(packageId);
                    if (routeId) {
                        const evidence = routeZoneEvidenceFromHistory(historyData, routeId);
                        if (evidence) upsertStageZoneRecord(routeId, evidence.zone, 'package-history', evidence.evidenceTime || Date.now());
                    }

                    return packageResultFromApi(detailData, historyData, packageId);
                }

                async function analyzeRoute(route, routeIndex, workerId) {
                    appendDebug(`[API Worker ${workerId}] [${route.routeId}] BEGIN route ${routeIndex + 1}/${routes.length}. GUID=${route.guid}; Stage by=${route.stageBy || '(blank)'}.`);

                    let routeResult;
                    try {
                        routeResult = await getRouteResult(route);
                    } catch (error) {
                        appendDebug(`[${route.routeId}] ROUTE API ERROR — ${error.message}`);
                        return {
                            routeId: route.routeId,
                            status: 'ERROR',
                            reason: 'Route Details API could not be read after retries.',
                            error: error.message,
                            routeResult: null,
                            packageAnalyses: [],
                            verifiedMissingCount: 0,
                            oldEnoughCount: 0,
                            earlyStopped: false
                        };
                    }

                    appendDebug(
                        `[${route.routeId}] ROUTE API READ — total=${routeResult.totalPackages}, stowed=${routeResult.stowedCount}, ` +
                        `notStowed=${routeResult.notStowedCount}.`
                    );

                    try {
                        const routeZone = await learnZoneForRoute(
                            route,
                            routeResult,
                            getPackageHistoryData,
                            { log: message => appendDebug(message), allowHistory: false }
                        );
                        if (routeZone) appendDebug(`[ZONE] [${route.routeId}] ${routePrefixFromCode(route.routeId)} → ${routeZone}.`);
                    } catch (error) {
                        appendDebug(`[ZONE] [${route.routeId}] Zone learning skipped: ${error.message}`);
                    }

                    const notStowed = routeResult.notStowedPackages || [];
                    if (!notStowed.length) {
                        appendDebug(`[${route.routeId}] NO MATCH — no not-stowed packages.`);
                        return {
                            routeId: route.routeId,
                            status: 'NO MATCH',
                            reason: 'No not-stowed packages.',
                            routeResult,
                            packageAnalyses: [],
                            verifiedMissingCount: 0,
                            oldEnoughCount: 0,
                            earlyStopped: false
                        };
                    }

                    if (isCompletelyUnstowed(routeResult)) {
                        const reason = `Route is completely unstowed (${routeResult.notStowedCount}/${routeResult.totalPackages} packages not stowed); excluded from matching.`;
                        appendDebug(`[${route.routeId}] NO MATCH — ${reason}`);
                        return {
                            routeId: route.routeId,
                            status: 'NO MATCH',
                            reason,
                            routeResult,
                            packageAnalyses: [],
                            verifiedMissingCount: 0,
                            oldEnoughCount: 0,
                            earlyStopped: true
                        };
                    }

                    appendDebug(`[${route.routeId}] Not-stowed TBAs (${notStowed.length}): ${notStowed.join(', ')}.`);

                    const packageAnalyses = [];
                    let routePackageType = '';
                    let verifiedMissingCount = 0;
                    let oldEnoughCount = 0;
                    let earlyStopped = false;
                    let finalStatus = null;
                    let finalReason = null;
                    let finalError = null;

                    for (let i = 0; i < notStowed.length; i++) {
                        const packageId = notStowed[i];
                        appendDebug(`[${route.routeId}] Package ${i + 1}/${notStowed.length}: ${packageId}.`);

                        try {
                            const pkg = await getPackageResult(packageId, route.routeId);
                            let ageMinutes = null;
                            let agePass = null;

                            if (pkg.latestAssociateInduction && Number.isFinite(pkg.latestAssociateInduction.timestamp)) {
                                ageMinutes = Math.max(0, Math.floor((Date.now() - pkg.latestAssociateInduction.timestamp) / 60000));
                                agePass = ageMinutes >= ageThresholdMinutes;
                            }

                            const analysis = { ...pkg, ageMinutes, agePass };
                            packageAnalyses.push(analysis);

                            const pkgManifestRouteCode = normalizeManifestRouteCode(pkg.manifestRouteCode);
                            if (pkgManifestRouteCode) {
                                if (!routePackageType) {
                                    routePackageType = pkgManifestRouteCode;
                                    appendDebug(`[${route.routeId}] Package Type identified as ${routePackageType} from ${packageId}.`);
                                } else if (routePackageType !== pkgManifestRouteCode) {
                                    finalStatus = 'ERROR';
                                    finalReason = `Conflicting Manifest Route Codes were found within the route (${routePackageType} and ${pkgManifestRouteCode}).`;
                                    finalError = `${packageId}: Manifest Route Code ${pkgManifestRouteCode} conflicts with ${routePackageType}.`;
                                    earlyStopped = true;
                                    break;
                                }

                                if (!packageTypeMatchesFilter(routePackageType, packageTypeFilter)) {
                                    finalStatus = 'NO MATCH';
                                    finalReason = `Package Type ${routePackageType} does not match selected ${packageTypeFilter}.`;
                                    earlyStopped = true;
                                    appendDebug(`[${route.routeId}] NO MATCH — ${finalReason}`);
                                    break;
                                }
                            }

                            if (!pkg.isInducted) {
                                appendDebug(`[${packageId}] Status=${pkg.currentStatus || '?'}. NOT MISSING.`);
                                continue;
                            }

                            verifiedMissingCount++;

                            if (!pkg.latestAssociateInduction || ageMinutes === null) {
                                appendDebug(`[${packageId}] VERIFIED MISSING but AGE UNKNOWN — no usable @amazon.com Inducted history event.`);
                                finalStatus = 'ERROR';
                                finalReason = 'A verified missing package had an unknown induction age.';
                                finalError = `${packageId}: no usable associate Inducted timestamp.`;
                                earlyStopped = true;
                                break;
                            }

                            if (agePass) oldEnoughCount++;

                            appendDebug(
                                `[${packageId}] VERIFIED MISSING — latest associate induction ${pkg.latestAssociateInduction.dateText} ` +
                                `by ${pkg.latestAssociateInduction.processedBy}; age=${ageMinutes}m; ` +
                                `age ${agePass ? 'PASS' : 'FAIL'} (>=${ageThresholdMinutes}m).`
                            );

                            if (!agePass) {
                                finalStatus = 'NO MATCH';
                                finalReason = `${packageId} is verified missing but only ${ageMinutes}m old; requires ≥ ${ageThresholdMinutes}m.`;
                                earlyStopped = true;
                                break;
                            }

                            if (verifiedMissingCount > maxMissing) {
                                finalStatus = 'NO MATCH';
                                finalReason = `Verified missing count exceeded the maximum of ${maxMissing}.`;
                                earlyStopped = true;
                                break;
                            }
                        } catch (error) {
                            packageAnalyses.push({
                                packageId,
                                error: error.message,
                                currentStatus: null,
                                isInducted: null,
                                ageMinutes: null,
                                agePass: null
                            });
                            appendDebug(`[${packageId}] PACKAGE API ERROR — ${error.message}`);
                            finalStatus = 'ERROR';
                            finalReason = 'A not-stowed package API lookup failed after retries.';
                            finalError = `${packageId}: ${error.message}`;
                            earlyStopped = true;
                            break;
                        }
                    }

                    if (!finalStatus && packageTypeFilter !== 'BOTH' && !routePackageType) {
                        finalStatus = 'ERROR';
                        finalReason = `Could not determine Manifest Route Code required for Package Type ${packageTypeFilter}.`;
                        finalError = 'Package Detail did not provide a usable Manifest Route Code for the checked package(s).';
                    }

                    if (!finalStatus) {
                        if (verifiedMissingCount === 0) {
                            finalStatus = 'NO MATCH';
                            finalReason = 'Not-stowed packages were found, but none currently have Status = INDUCTED.';
                        } else if (verifiedMissingCount > maxMissing) {
                            finalStatus = 'NO MATCH';
                            finalReason = `Verified missing count ${verifiedMissingCount} exceeds maximum ${maxMissing}.`;
                        } else if (oldEnoughCount !== verifiedMissingCount) {
                            finalStatus = 'NO MATCH';
                            finalReason = 'At least one verified missing package did not meet the age threshold.';
                        } else {
                            finalStatus = 'MATCH';
                            finalReason = `${verifiedMissingCount} verified missing package(s), all ≥ ${ageThresholdMinutes}m, within maximum ${maxMissing}; Package Type ${routePackageType || 'not required (BOTH)'}.`;
                        }
                    }

                    appendDebug(
                        `[${route.routeId}] ${finalStatus} — packageType=${routePackageType || 'UNKNOWN'}, verifiedMissing=${verifiedMissingCount}, ` +
                        `oldEnough=${oldEnoughCount}, checked=${packageAnalyses.length}/${notStowed.length}. ${finalReason}`
                    );

                    return {
                        routeId: route.routeId,
                        status: finalStatus,
                        reason: finalReason,
                        error: finalError,
                        routeResult,
                        routePackageType,
                        packageAnalyses,
                        verifiedMissingCount,
                        oldEnoughCount,
                        earlyStopped
                    };
                }

                async function apiWorker(workerId) {
                    while (true) {
                        const routeIndex = nextRouteIndex++;
                        if (routeIndex >= routes.length) return;

                        const route = routes[routeIndex];
                        const analysis = await analyzeRoute(route, routeIndex, workerId);
                        analysis.route = route;
                        routeAnalyses[routeIndex] = analysis;
                        completedRoutes++;

                        const completed = routeAnalyses.filter(Boolean);
                        const matchesSoFar = completed.filter(item => item.status === 'MATCH').length;
                        const errorsSoFar = completed.filter(item => item.status === 'ERROR').length;
                        summary.innerHTML =
                            `<strong>API scanned ${completedRoutes} of ${routes.length} route(s).</strong> ` +
                            `Matches: ${matchesSoFar} &nbsp;|&nbsp; Errors: ${errorsSoFar}`;
                        resultsBox.innerHTML = renderFullScanResults(completed, ageThresholdMinutes, maxMissing, packageTypeFilter);
                    }
                }

                try {
                    const workerCount = Math.min(API_ROUTE_CONCURRENCY, routes.length);
                    await Promise.all(Array.from({ length: workerCount }, (_, index) => apiWorker(index + 1)));

                    const completedAnalyses = routeAnalyses.filter(Boolean);
                    const matches = completedAnalyses.filter(item => item.status === 'MATCH');
                    const errors = completedAnalyses.filter(item => item.status === 'ERROR');
                    const elapsedSeconds = Math.round((Date.now() - scanStartedAt) / 1000);

                    appendDebug(
                        `FULL API SCAN COMPLETE — ${completedAnalyses.length}/${routes.length} route(s); ` +
                        `${matches.length} MATCH; ${errors.length} ERROR; ${elapsedSeconds}s.`
                    );

                    setScanStatus('complete');
                    resultsBox.innerHTML = renderFullScanResults(completedAnalyses, ageThresholdMinutes, maxMissing, packageTypeFilter);
                    summary.innerHTML = '';
                    summary.style.display = 'none';
                    title.textContent = matches.length
                        ? `Route Forcer — ${matches.length} Match${matches.length === 1 ? '' : 'es'}`
                        : 'Route Forcer — No Matches';

                    lastQualifyingRoutes = matches.map(item => ({
                        routeId: item.routeId,
                        route: item.route,
                        stationCode,
                        analysis: item,
                        forced: false
                    }));

                    latestForceContext = {
                        stationCode,
                        ageThresholdMinutes,
                        maxMissing,
                        packageTypeFilter,
                        apiDate,
                        callApiWithRetry,
                        getRouteResult,
                        getPackageResult,
                        routeAnalyses
                    };

                    openReadyButton.textContent = `Open Ready Routes (${lastQualifyingRoutes.length})`;
                    openReadyButton.disabled = lastQualifyingRoutes.length === 0;
                    openReadyButton.style.cursor = lastQualifyingRoutes.length ? 'pointer' : 'default';
                    openReadyButton.style.backgroundColor = lastQualifyingRoutes.length ? '#ffffff' : '#f7f7f7';
                    openReadyButton.style.color = lastQualifyingRoutes.length ? '#111' : '#888';
                    setForceButtonState();

                    if (autoForceRequested && lastQualifyingRoutes.length) {
                        appendDebug(`[FORCE] Auto Force was enabled at scan start. Beginning fresh revalidation of ${lastQualifyingRoutes.length} qualifying route(s).`);
                        scanInProgress = false;
                        await forceQualifyingRoutes('auto');
                        scanInProgress = true;
                    }
                } catch (error) {
                    setScanStatus('stopped', 'Scanning stopped');
                    appendDebug(`FULL API SCAN FATAL ERROR — ${error.message}`);
                    summary.innerHTML = `<strong>API scan stopped:</strong> ${escapeHtml(error.message)}`;
                } finally {
                    scanInProgress = false;
                    checkButton.disabled = false;
                    clearResultsButton.disabled = false;
                    autoForceCheckbox.disabled = false;
                    clearResultsButton.style.cursor = 'pointer';
                    clearResultsButton.style.backgroundColor = '#ffffff';
                    clearResultsButton.style.color = '#111';
                    checkButton.style.cursor = 'pointer';
                    checkButton.textContent = 'Scan All Not Ready Routes (API)';
                    checkButton.style.backgroundColor = '#ffffff';
                    setForceButtonState();
                    resetHeaderActionButtons();
                }
            });

            rfLog('Route Forcer injected.');
        }

        hydrateStageZoneCache();
        setTimeout(() => { if (!getStationCode()) hydrateStageZoneCache(); }, 3000);
        injectNativeStageRouteLinks();
        setInterval(injectRouteForcerPanel, 1000);
        setInterval(injectNativeStageRouteLinks, 1000);
        setInterval(injectStageZoneLabels, 1000);
        setInterval(applyStageProgressDisplay, 1000);
        setInterval(() => {
            const el = document.getElementById('rfDiagText');
            if (!el) return;
            const text = `v5.27.4 · station ${getStationCode() || '?'} · API ok ${rfDiag.apiOk} / fail ${rfDiag.apiFail} · ${rfDiag.lastStep} · key ${rfDiag.keySource || '?'} · assoc ${rfDiag.assocSource || '?'} · type col ${rfDiag.typeColumn} · checks ${stagePackageIssueCache.size}` +
                (rfDiag.lastError ? ` · last error: ${rfDiag.lastError}` : '');
            if (el.textContent !== text) el.textContent = text;
        }, 1000);
        setTimeout(() => refreshStageProgressCounts('initial page load'), 2500);
        setInterval(() => refreshStageProgressCounts('20-second refresh'), RF_STAGE_PROGRESS_REFRESH_MS);
        setTimeout(() => refreshZoneMappingsFromStage('initial page load'), 5000);
        setInterval(() => refreshZoneMappingsFromStage('periodic refresh'), RF_ZONE_REFRESH_INTERVAL_MS);
    }
})();