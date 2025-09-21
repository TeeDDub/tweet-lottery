const DEBUG = true;
const log = (...args) => { if (DEBUG) console.log('[TweetLottery]', ...args); };

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function openAndCollectWithPolling(url, extractor, updateStageCount, opts = {}) {
    const { active = false, keepOpenMs = 0, debugName, usePopupWindow = false, focused = false, windowBounds, useDebugger = true } = opts;
    log('openAndCollectWithPolling:start', { url, active, keepOpenMs, debugName, usePopupWindow });
    let tabId = null;
    let winId = null;
    let pollTimer = null;
    let seen = new Set();
    const stage = url.includes('/retweets') ? 'retweets' : (url.includes('/quotes') ? 'quotes' : 'unknown');
    try {
        if (usePopupWindow) {
            const bounds = windowBounds || { width: 900, height: 740 };
            const createOpts = { url, focused: !!focused, type: 'popup', width: bounds.width, height: bounds.height };
            if (typeof bounds.left === 'number') createOpts.left = bounds.left;
            if (typeof bounds.top === 'number') createOpts.top = bounds.top;
            const win = await chrome.windows.create(createOpts);
            winId = win.id || null;
            try {
                const tabs = await chrome.tabs.query({ windowId: winId, active: true });
                if (tabs && tabs[0]) tabId = tabs[0].id;
            } catch {}
        } else {
            const tab = await chrome.tabs.create({ url, active });
            tabId = tab.id;
        }
        // Attach debugger to avoid throttling
        const dbgTarget = { tabId };
        let dbgAttached = false;
        if (useDebugger) {
            try {
                await new Promise((res, rej) => chrome.debugger.attach(dbgTarget, '1.3', err => err ? rej(err) : res()));
                dbgAttached = true;
                await new Promise((res) => chrome.debugger.sendCommand(dbgTarget, 'Page.enable', {}, () => res()));
                await new Promise((res) => chrome.debugger.sendCommand(dbgTarget, 'Emulation.setFocusEmulationEnabled', { enabled: true }, () => res()));
                await new Promise((res) => chrome.debugger.sendCommand(dbgTarget, 'Emulation.setIdleOverride', { isUserActive: true, isScreenUnlocked: true }, () => res()));
            } catch (e) {
                log('debugger:attach:error', e?.message || String(e));
            }
        }
        // Wait for ready
        const waitStart = Date.now();
        while (Date.now() - waitStart < 15000) {
            try {
                const [{ result: ready } = {}] = await chrome.scripting.executeScript({
                    target: { tabId },
                    func: () => {
                        const rs = document.readyState;
                        const hasMain = !!document.querySelector('main');
                        return rs === 'complete' && hasMain;
                    }
                });
                if (ready) break;
            } catch {}
            await sleep(300);
        }
        await sleep(500);

        // Start polling visible usernames and accumulate unique count per stage
        let polling = false;
        const doPoll = async () => {
            if (polling) return;
            polling = true;
            try {
                const [{ result: usernames } = {}] = await chrome.scripting.executeScript({
                    target: { tabId },
                    func: () => {
                        function matchUsernameFromHref(href) {
                            if (!href) return null;
                            const m = href.match(/^\/(?!home$|explore$|settings|compose|messages|notifications|i\/|search$)([A-Za-z0-9_]{1,15})(?:[\/?]|$)/);
                            return m ? m[1] : null;
                        }
                        const scope = document.querySelector('main') || document;
                        const out = [];
                        if (location.pathname.includes('/retweets')) {
                            const anchors = Array.from(scope.querySelectorAll('a[href^="/"][role="link"]'));
                            for (const a of anchors) {
                                const u = matchUsernameFromHref(a.getAttribute('href') || '');
                                if (u) out.push(u.toLowerCase());
                            }
                        } else if (location.pathname.includes('/quotes')) {
                            const articles = Array.from(scope.querySelectorAll('article[data-testid="tweet"]'));
                            for (const article of articles) {
                                const a = article.querySelector('[data-testid="User-Name"] a[role="link"][href^="/"]');
                                if (!a) continue;
                                const u = matchUsernameFromHref(a.getAttribute('href') || '');
                                if (u) out.push(u.toLowerCase());
                            }
                        } else {
                            const anchors = Array.from(scope.querySelectorAll('a[href^="/"][role="link"]'));
                            for (const a of anchors) {
                                const u = matchUsernameFromHref(a.getAttribute('href') || '');
                                if (u) out.push(u.toLowerCase());
                            }
                        }
                        const uniq = Array.from(new Set(out));
                        return uniq;
                    }
                });
                if (Array.isArray(usernames)) {
                    for (const u of usernames) seen.add(u);
                    try { updateStageCount(seen.size, stage); } catch {}
                }
            } catch {}
            finally { polling = false; }
        };
        pollTimer = setInterval(doPoll, 1000);
        // initial poll
        try { await doPoll(); } catch {}

        // Run extractor to fully collect
        const [{ result } = {}] = await chrome.scripting.executeScript({
            target: { tabId },
            func: extractor
        });
        log('openAndCollectWithPolling:done', { url, users: result?.users?.length || 0, errors: result?.errors?.length || 0 });

        // Final stageCount update to settle at final size
        try { updateStageCount(seen.size, stage); } catch {}

        // Optionally keep open briefly
        if (keepOpenMs > 0) {
            try { await sleep(keepOpenMs); } catch {}
        }
        return result || { users: [], errors: ['no_result'] };
    } catch (e) {
        log('openAndCollectWithPolling:error', { url, error: e?.message || String(e) });
        return { users: [], errors: [e?.message || String(e)] };
    } finally {
        try { if (pollTimer) clearInterval(pollTimer); } catch {}
        try { await new Promise((res) => chrome.debugger.detach({ tabId }, () => res())); } catch {}
        if (usePopupWindow && winId != null) {
            try { await chrome.windows.remove(winId); } catch {}
        } else if (!usePopupWindow && tabId != null) {
            try { await chrome.tabs.remove(tabId); } catch {}
        }
    }
}

async function openAndCollect(url, extractor, opts = {}) {
    const { active = false, keepOpenMs = 0, debugName, usePopupWindow = false, focused = false, windowBounds, useDebugger = true } = opts;
    log('openAndCollect:start', { url, active, keepOpenMs, debugName, usePopupWindow });
    let tabId = null;
    let winId = null;
    if (usePopupWindow) {
        // Create a small popup within visible screen; avoid offscreen bounds to satisfy Chrome constraints
        const bounds = windowBounds || { width: 900, height: 740 };
        const createOpts = { url, focused: !!focused, type: 'popup', width: bounds.width, height: bounds.height };
        if (typeof bounds.left === 'number') createOpts.left = bounds.left;
        if (typeof bounds.top === 'number') createOpts.top = bounds.top;
        const win = await chrome.windows.create(createOpts);
        winId = win.id || null;
        try {
            const tabs = await chrome.tabs.query({ windowId: winId, active: true });
            if (tabs && tabs[0]) tabId = tabs[0].id;
        } catch {}
    } else {
        const tab = await chrome.tabs.create({ url, active });
        tabId = tab.id;
    }
    try {
        // Optionally attach debugger to prevent background throttling
        const dbgTarget = { tabId };
        let dbgAttached = false;
        if (useDebugger) {
            try {
                await new Promise((res, rej) => chrome.debugger.attach(dbgTarget, '1.3', err => err ? rej(err) : res()));
                dbgAttached = true;
                // Enable page domain and emulate focus/idle active
                await new Promise((res) => chrome.debugger.sendCommand(dbgTarget, 'Page.enable', {}, () => res()));
                await new Promise((res) => chrome.debugger.sendCommand(dbgTarget, 'Emulation.setFocusEmulationEnabled', { enabled: true }, () => res()));
                await new Promise((res) => chrome.debugger.sendCommand(dbgTarget, 'Emulation.setIdleOverride', { isUserActive: true, isScreenUnlocked: true }, () => res()));
            } catch (e) {
                log('debugger:attach:error', e?.message || String(e));
            }
        }
        // Wait until document is ready and main container exists
        const waitStart = Date.now();
        while (Date.now() - waitStart < 15000) {
            try {
                const [{ result: ready } = {}] = await chrome.scripting.executeScript({
                    target: { tabId },
                    func: () => {
                        const rs = document.readyState;
                        const hasMain = !!document.querySelector('main');
                        return rs === 'complete' && hasMain;
                    }
                });
                if (ready) break;
            } catch {}
            await sleep(300);
        }
        // Small settle wait
        await sleep(500);

        // Inject collector script
        const [{ result } = {}] = await chrome.scripting.executeScript({
            target: { tabId },
            func: extractor
        });
        log('openAndCollect:done', { url, users: result?.users?.length || 0, errors: result?.errors?.length || 0 });

        // Optionally keep tab open a bit for visual verification
        if (keepOpenMs > 0) {
            try { await sleep(keepOpenMs); } catch {}
        }

        return result || { users: [], errors: ['no_result'] };
    } catch (e) {
        log('openAndCollect:error', { url, error: e?.message || String(e) });
        return { users: [], errors: [e?.message || String(e)] };
    } finally {
        // Detach debugger if attached
        try { await new Promise((res) => chrome.debugger.detach({ tabId }, () => res())); } catch {}
        if (usePopupWindow && winId != null) {
            try { await chrome.windows.remove(winId); } catch {}
        } else if (!usePopupWindow && tabId != null) {
            try { await chrome.tabs.remove(tabId); } catch {}
        }
    }
}

function uniqueByUsername(users) {
	const before = users?.length || 0;
	const map = new Map();
	for (const u of users) {
		const key = u?.username ? u.username.toLowerCase() : '';
		if (!key) continue;
		const existing = map.get(key);
		if (existing) {
			map.set(key, {
				...existing,
				...u,
				followsYou: existing.followsYou || u.followsYou || false
			});
		} else {
			map.set(key, { ...u, followsYou: !!u.followsYou });
		}
	}
	const after = map.size;
	log('uniqueByUsername', { before, after });
	return Array.from(map.values());
}

function pickRandom(users, n) {
	log('pickRandom:start', { pool: users.length, n });
	const list = [...users];
	for (let i = list.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[list[i], list[j]] = [list[j], list[i]];
	}
	const picked = list.slice(0, n);
	log('pickRandom:done', { picked: picked.length });
	return picked;
}

async function isFollowingMe(username) {
	// Heuristic: open profile page and check for "Follows you" badge in DOM
	log('isFollowingMe:start', { username });
	const url = `https://x.com/${username}`;
	const res = await openAndCollect(url, () => {
		console.log('[TweetLottery][extractor] check followsYou on profile');
		const marker = Array.from(document.querySelectorAll('[data-testid="UserProfileHeader_Items"] span, [dir="auto"] span'))
			.map(s => s.textContent?.trim()).filter(Boolean);
		const followsYou = marker.some(t => /Follows you|나를 팔로우 중/i.test(t));
		console.log('[TweetLottery][extractor] followsYou:', followsYou);
		return { users: [], followsYou };
	});
	log('isFollowingMe:done', { username, followsYou: !!res.followsYou });
	return !!res.followsYou;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	(async () => {
		if (message?.type === 'COLLECT_AND_PICK') {
			const { meta, count, followOnly } = message.payload || {};
			// Prefer tweetUrl from content to avoid parsing issues
			const tweetUrl = meta?.tweetUrl || `https://x.com/${meta.author}/status/${meta.id}`;
			log('COLLECT_AND_PICK:start', { meta, count, followOnly, tweetUrl });

			const retweetsUrl = `${tweetUrl}/retweets`;
			const quotesUrl = `${tweetUrl}/quotes`;

			const extractor = () => {
				const errors = [];
				console.log('[TweetLottery][extractor] start', location.pathname);
				function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
				const IS_RETWEETS = location.pathname.includes('/retweets');
				const IS_QUOTES = location.pathname.includes('/quotes');
				const SCROLL_MAX_MS = (IS_RETWEETS || IS_QUOTES) ? 180000 : 90000;
				const SETTLE_TICKS = (IS_RETWEETS || IS_QUOTES) ? 10 : 8;
				const collected = new Map();
				function upsertCollected(user) {
					if (!user || !user.username) return;
					const key = String(user.username).toLowerCase();
					const prev = collected.get(key);
					if (prev) {
						collected.set(key, { ...prev, ...user, followsYou: prev.followsYou || user.followsYou || false });
					} else {
						collected.set(key, { ...user, followsYou: !!user.followsYou });
					}
				}
				function collectVisible(scope) {
					const root = scope || document;
					if (IS_RETWEETS) {
                        const cells = Array.from(root.querySelectorAll('main button, main div[data-testid="UserCell"], main div[data-testid="cellInnerDiv"]'));
						cells.forEach(cell => {
							const a = cell.querySelector('[data-testid="User-Name"] a[role="link"][href^="/"], a[role="link"][href^="/"]');
							if (!a) return;
							const href = a.getAttribute('href') || '';
							const uname = matchUsernameFromHref(href);
							if (!uname) return;
							const nameEl = cell.querySelector('[data-testid="User-Name"] div[dir="auto"] span, [data-testid="User-Name"] span, [dir="auto"] span') || a;
							const displayName = (nameEl?.textContent || uname).trim();
							const badgeText = Array.from(cell.querySelectorAll('[data-testid="userFollowIndicator"] span, [data-testid="User-Name"] [dir="auto"] span, [dir="auto"] span'))
								.map(s => s.textContent?.trim()).filter(Boolean);
							const followsYou = badgeText.some(t => /Follows you|나를 팔로우 중|나를 팔로우합니다/i.test(t));
							upsertCollected({ username: uname, displayName, followsYou });
						});
					} else if (IS_QUOTES) {
                        const articles = Array.from(root.querySelectorAll('main article[data-testid="tweet"]'));
						articles.forEach(article => {
							const a = article.querySelector('[data-testid="User-Name"] a[role="link"][href^="/"]');
							if (!a) return;
							const href = a.getAttribute('href') || '';
							const username = matchUsernameFromHref(href);
							if (!username) return;
							const nameEl = a.closest('[data-testid="User-Name"]')?.querySelector('div[dir="auto"] span, span') || a;
							const displayName = (nameEl?.textContent || a.textContent || username).trim();
							const badgeText = Array.from(article.querySelectorAll('[data-testid="User-Name"] [dir="auto"] span, [data-testid="userFollowIndicator"] span'))
								.map(s => s.textContent?.trim()).filter(Boolean);
							const followsYou = badgeText.some(t => /Follows you|나를 팔로우 중|나를 팔로우합니다/i.test(t));
							upsertCollected({ username, displayName, followsYou });
						});
					} else {
                        const anchors = Array.from(root.querySelectorAll('main a[href^="/"][role="link"]'));
						anchors.forEach(a => {
							const href = a.getAttribute('href') || '';
							const username = matchUsernameFromHref(href);
							if (!username) return;
							const displayName = (a.textContent || username).trim();
							upsertCollected({ username, displayName, followsYou: false });
						});
					}
				}
				function findTimeline() {
					// 스크롤 가능한 타임라인 컨테이너 탐색 (i18n 대비: aria-label 내 timeline/타임라인 여부는 힌트로만 사용)
					const sections = Array.from(document.querySelectorAll('section[role="region"] div[aria-label]'));
					const candidates = sections
						.map(el => ({ el, label: (el.getAttribute('aria-label') || '').toLowerCase() }))
						.filter(o => o.el)
						.sort((a, b) => (a.label.includes('timeline') ? -1 : 0) - (b.label.includes('timeline') ? -1 : 0))
						.map(o => o.el);
					// 아이템이 실제로 들어있는 컨테이너를 우선 선택
					for (const el of candidates) {
						const hasRt = el.querySelector('div[data-testid="UserCell"]');
						const hasQt = el.querySelector('article[data-testid="tweet"]');
						if (hasRt || hasQt) return el;
					}
					// fallback
					return document.querySelector('main[role="main"] div[data-testid="primaryColumn"] section[role="region"] div[aria-label]')
						|| document.scrollingElement
						|| document.body;
				}
				function findEngagementRegion() {
					// Try to scope to the engagement area (tabs: Quotes/Retweets/Likes)
					const regions = Array.from(document.querySelectorAll('main [role="region"]'));
					for (const region of regions) {
						const heading = region.querySelector('h1,h2,h3');
						const t = (heading?.textContent || '').trim().toLowerCase();
						if (location.pathname.includes('/retweets') && (/retweet|재게시/.test(t))) return region;
						if (location.pathname.includes('/quotes') && (/quote|인용/.test(t))) return region;
					}
					return null;
				}
                function matchUsernameFromHref(href) {
                    if (!href) return null;
                    const m = href.match(/^\/(?!home$|explore$|settings|compose|messages|notifications|i\/|search$)([A-Za-z0-9_]{1,15})(?:[\/?]|$)/);
                    return m ? m[1] : null;
                }
                async function waitForList(maxMs = 20000) {
					const start = Date.now();
					while (Date.now() - start < maxMs) {
                        const timeline = findEngagementRegion() || findTimeline();
                        const hasCells = document.querySelector('div[data-testid="UserCell"], div[data-testid="cellInnerDiv"], button a[href^="/"][role="link"]');
                        const hasQuotes = document.querySelector('article[data-testid="tweet"]');
                        let hasUserAnchors = false;
                        if (timeline) {
                            const anchors = Array.from(timeline.querySelectorAll('a[href^="/"][role="link"]'));
                            hasUserAnchors = anchors.some(a => matchUsernameFromHref(a.getAttribute('href') || ''));
                        }
                        if ((timeline && (hasCells || hasQuotes || hasUserAnchors))) return true;
						await sleep(300);
					}
					return false;
				}
				async function autoScrollUntilSettle(maxMs = SCROLL_MAX_MS) {
					const start = Date.now();
					let stable = 0;
					let lastHeight = 0;
					let lastCount = 0;
					let lastScrollTop = -1;
                    function getTimeline() { return findEngagementRegion() || findTimeline() || document.scrollingElement || document.body; }
                    function countItems(scope) {
						if (!scope) return 0;
                        if (location.pathname.includes('/retweets')) {
                            const cellCount = scope.querySelectorAll('div[data-testid="UserCell"]').length;
                        const anchors = Array.from(scope.querySelectorAll('main a[href^="/"][role="link"]'));
                            const uniq = new Set();
                            for (const a of anchors) {
                                const uname = matchUsernameFromHref(a.getAttribute('href') || '');
                                if (uname) uniq.add(uname.toLowerCase());
                            }
                            return Math.max(cellCount, uniq.size);
                        }
						if (location.pathname.includes('/quotes')) return scope.querySelectorAll('article[data-testid="tweet"]').length;
						return scope.querySelectorAll('a[href^="/"][role="link"]').length;
					}
                    const scrollLastItemIntoView = (scope) => {
						let last;
                        if (location.pathname.includes('/retweets')) {
                            const nodes = scope.querySelectorAll('button, div[data-testid="UserCell"]');
							last = nodes[nodes.length - 1];
						} else if (location.pathname.includes('/quotes')) {
							const nodes = scope.querySelectorAll('article[data-testid="tweet"]');
							last = nodes[nodes.length - 1];
						}
						if (last && last.scrollIntoView) {
							try { last.scrollIntoView({ block: 'end' }); } catch {}
						}
					};
					const tryClickShowMore = (scope) => {
						let clicked = false;
						const btns = Array.from((scope || document).querySelectorAll('button[role="button"], div[role="button"]'));
						for (const b of btns) {
							const t = (b.textContent || '').trim();
							if (/show more|더 보기|더보기|더 보 기|더 표시|more replies|더 많은 답글/i.test(t)) {
								try { b.click(); clicked = true; } catch {}
							}
						}
						if (clicked) console.log('[TweetLottery][extractor] clicked show more');
					};
					while (Date.now() - start < maxMs) {
						const timeline = getTimeline();
						const prevTop = timeline.scrollTop;
						// 스크롤 시도: 타임라인 최하단으로, 마지막 아이템 intoView, window도 함께 스크롤
						try { timeline.scrollTop = timeline.scrollHeight; } catch {}
						try { window.scrollTo(0, document.body.scrollHeight); } catch {}
						scrollLastItemIntoView(timeline);
						tryClickShowMore(timeline);
						// 현재 보이는 항목 누적 수집 (가상 리스트 보전)
						try { collectVisible(timeline); } catch {}
						await sleep(1000);
						const newHeight = Math.max(document.body.scrollHeight, timeline.scrollHeight || 0);
                    const newCount = countItems(timeline);
                    console.log('[TweetLottery][extractor] scroll', { newHeight, newCount, stable, collected: collected.size });
						const spinner = document.querySelector('[role="progressbar"], [data-testid="Spinner"]');
						const moved = timeline.scrollTop !== lastScrollTop && timeline.scrollTop !== prevTop;
						if ((newHeight <= lastHeight && newCount <= lastCount && !moved)) {
							stable++;
						} else {
							stable = 0;
						}
						lastHeight = Math.max(lastHeight, newHeight);
						lastCount = Math.max(lastCount, newCount);
						lastScrollTop = timeline.scrollTop;
						if (stable >= SETTLE_TICKS && !spinner) {
							console.log('[TweetLottery][extractor] settle');
							break;
						}
					}
				}
                function scrapeUsers() {
					const users = new Map();
                    const scope = findEngagementRegion() || findTimeline() || document;
					if (location.pathname.includes('/retweets')) {
                        const cells = Array.from(scope.querySelectorAll('button, div[data-testid="UserCell"], div[data-testid="cellInnerDiv"]'));
                        console.log('[TweetLottery][extractor] retweets scope counts', {
                            cells: cells.length,
                            userCells: scope.querySelectorAll('div[data-testid="UserCell"]').length,
                            cellInnerDiv: scope.querySelectorAll('div[data-testid="cellInnerDiv"]').length
                        });
                        cells.forEach(cell => {
                            const a = cell.querySelector('[data-testid="User-Name"] a[role="link"][href^="/"], a[role="link"][href^="/"]');
                            if (!a) return;
                            const href = a.getAttribute('href') || '';
                            const uname = matchUsernameFromHref(href);
                            if (!uname) return;
                            const nameEl = cell.querySelector('[data-testid="User-Name"] div[dir="auto"] span, [data-testid="User-Name"] span, [dir="auto"] span') || a;
                            const displayName = (nameEl?.textContent || uname).trim();
                            const badgeText = Array.from(cell.querySelectorAll('[data-testid="userFollowIndicator"] span, [data-testid="User-Name"] [dir="auto"] span, [dir="auto"] span'))
                                .map(s => s.textContent?.trim()).filter(Boolean);
                            const followsYou = badgeText.some(t => /Follows you|나를 팔로우 중|나를 팔로우합니다/i.test(t));
                            users.set(uname.toLowerCase(), { username: uname, displayName, followsYou });
                        });
                        if (users.size === 0) {
                            const anchors = Array.from(scope.querySelectorAll('a[href^="/"][role="link"]'));
                            let matched = 0;
                            anchors.forEach(a => {
                                const href = a.getAttribute('href') || '';
                                const uname = matchUsernameFromHref(href);
                                if (!uname) return;
                                matched++;
                                if (users.has(uname.toLowerCase())) return;
                                const container = a.closest('[data-testid="User-Name"]') || a.closest('button, div[data-testid="cellInnerDiv"], div[data-testid="UserCell"], article');
                                const nameEl = container?.querySelector('div[dir="auto"] span, span') || a;
                                const displayName = (nameEl?.textContent || uname).trim();
                                const badgeText = Array.from((container || scope).querySelectorAll('[data-testid="userFollowIndicator"] span'))
                                    .map(s => s.textContent?.trim()).filter(Boolean);
                                const followsYou = badgeText.some(t => /Follows you|나를 팔로우 중|나를 팔로우합니다/i.test(t));
                                users.set(uname.toLowerCase(), { username: uname, displayName, followsYou });
                            });
                            console.log('[TweetLottery][extractor] retweets fallback anchors matched', matched);
                        }
                        console.log('[TweetLottery][extractor] parsed retweets users', users.size);
					} else if (location.pathname.includes('/quotes')) {
						const articles = Array.from(scope.querySelectorAll('article[data-testid="tweet"]'));
						articles.forEach(article => {
							const a = article.querySelector('[data-testid="User-Name"] a[role="link"][href^="/"]');
							if (!a) return;
							const href = a.getAttribute('href') || '';
							const m = href.match(/^\/(?!home$)([A-Za-z0-9_]{1,15})(?:\?|$|\/)\/?/);
							if (!m) return;
							const username = m[1];
							const nameEl = a.closest('[data-testid="User-Name"]')?.querySelector('div[dir="auto"] span, span');
							const displayName = (nameEl?.textContent || a.textContent || username).trim();
							const badgeText = Array.from(article.querySelectorAll('[data-testid="User-Name"] [dir="auto"] span, [data-testid="userFollowIndicator"] span'))
								.map(s => s.textContent?.trim()).filter(Boolean);
							const followsYou = badgeText.some(t => /Follows you|나를 팔로우 중|나를 팔로우합니다/i.test(t));
							users.set(username.toLowerCase(), { username, displayName, followsYou });
						});
						console.log('[TweetLottery][extractor] parsed quotes users', users.size);
					} else {
						const anchors = Array.from(scope.querySelectorAll('a[href^="/"][role="link"]'));
						anchors.forEach(a => {
							const href = a.getAttribute('href') || '';
							const m = href.match(/^\/(?!home$)([A-Za-z0-9_]{1,15})(?:\?|$|\/)\/?/);
							if (!m) return;
							const username = m[1];
							const displayName = (a.textContent || username).trim();
							users.set(username.toLowerCase(), { username, displayName, followsYou: false });
						});
						console.log('[TweetLottery][extractor] parsed fallback users', users.size);
					}
					return Array.from(users.values());
				}

				return waitForList().then(() => autoScrollUntilSettle(SCROLL_MAX_MS)).then(() => {
					// 마지막으로 한 번 더 보이는 항목 수집
					try { collectVisible(document); } catch {}
					const users = Array.from(collected.values());
					console.log('[TweetLottery][extractor] done with users', users.length);
					return { users, errors };
				});
			};

            const keepOpenMs = DEBUG ? 1200 : 0; // 디버그 시 잠깐 유지
            const originalTabId = sender?.tab?.id;
            // 사용자 비노출을 유지하되 렌더링을 보장하기 위해 포커스된 팝업을 화면 밖 좌표로 이동
            const usePopupWindow = true;
            // Place small popup near bottom-right to reduce disruption
            const windowBounds = { width: 900, height: 740 };
            const retweets = await openAndCollect(retweetsUrl, extractor, { usePopupWindow, keepOpenMs, debugName: 'retweets', focused: true, windowBounds });
            const quotes = await openAndCollect(quotesUrl, extractor, { usePopupWindow, keepOpenMs, debugName: 'quotes', focused: true, windowBounds });
            if (originalTabId) {
                try { await chrome.tabs.update(originalTabId, { active: true }); } catch {}
            }
			log('COLLECT_AND_PICK:collected', {
				retweets: retweets.users?.length || 0,
				quotes: quotes.users?.length || 0,
				rtErrors: retweets.errors?.length || 0,
				qtErrors: quotes.errors?.length || 0
			});

			let combined = uniqueByUsername([...(retweets.users || []), ...(quotes.users || [])]);

			// exclude author
			const beforeExclude = combined.length;
			combined = combined.filter(u => u.username.toLowerCase() !== meta.author.toLowerCase());
			log('excludeAuthor', { beforeExclude, afterExclude: combined.length, author: meta.author });

			if (followOnly) {
				log('followOnly:filter:start', { candidates: combined.length });
				const filtered = [];
				for (const u of combined) {
					try {
						if (u.followsYou === true) { filtered.push(u); continue; }
						if (u.followsYou === false) {
							// unknown vs false: if explicit false from badge, exclude without extra check
							continue;
						}
						// fallback (unknown): check profile
						if (await isFollowingMe(u.username)) filtered.push(u);
					} catch (e) {
						log('followOnly:check:error', { username: u.username, error: e?.message || String(e) });
					}
				}
				log('followOnly:filter:done', { before: combined.length, after: filtered.length });
				combined = filtered;
			}

			const winners = pickRandom(combined, count || 1);
			log('COLLECT_AND_PICK:done', { totalUnique: combined.length, winners: winners.map(w => w.username) });
			sendResponse({
				winners,
				totalUnique: combined.length,
				excludedAuthor: true,
				errors: [...(retweets.errors || []), ...(quotes.errors || [])]
			});
			return;
		}
		// default
		sendResponse({ ok: true });
	})()
	.catch(e => {
		log('onMessage:error', e?.message || String(e));
		sendResponse({ error: e?.message || String(e) });
	});
	return true; // keep channel open
});

chrome.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== 'COLLECT_AND_PICK') return;
    let cancelled = false;
    port.onDisconnect.addListener(() => { cancelled = true; });
    port.onMessage.addListener(async (msg) => {
        if (!msg || msg.type !== 'start') return;
        const { meta, count, followOnly } = msg.payload || {};
        const tweetUrl = meta?.tweetUrl || `https://x.com/${meta.author}/status/${meta.id}`;
        log('PORT:COLLECT_AND_PICK:start', { meta, count, followOnly, tweetUrl });
        try {
            const retweetsUrl = `${tweetUrl}/retweets`;
            const quotesUrl = `${tweetUrl}/quotes`;
            const counts = { retweets: 0, quotes: 0 };

            const extractor = () => {
                const errors = [];
                console.log('[TweetLottery][extractor] start', location.pathname);
                function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
                const IS_RETWEETS = location.pathname.includes('/retweets');
                const IS_QUOTES = location.pathname.includes('/quotes');
                const SCROLL_MAX_MS = (IS_RETWEETS || IS_QUOTES) ? 180000 : 90000;
                const SETTLE_TICKS = (IS_RETWEETS || IS_QUOTES) ? 10 : 8;
                const collected = new Map();
                function upsertCollected(user) {
                    if (!user || !user.username) return;
                    const key = String(user.username).toLowerCase();
                    const prev = collected.get(key);
                    if (prev) {
                        collected.set(key, { ...prev, ...user, followsYou: prev.followsYou || user.followsYou || false });
                    } else {
                        collected.set(key, { ...user, followsYou: !!user.followsYou });
                    }
                }
                function collectVisible(scope) {
                    const root = scope || document;
                    if (IS_RETWEETS) {
                        const cells = Array.from(root.querySelectorAll('main button, main div[data-testid="UserCell"], main div[data-testid="cellInnerDiv"]'));
                        cells.forEach(cell => {
                            const a = cell.querySelector('[data-testid="User-Name"] a[role="link"][href^="/"], a[role="link"][href^="/"]');
                            if (!a) return;
                            const href = a.getAttribute('href') || '';
                            const uname = matchUsernameFromHref(href);
                            if (!uname) return;
                            const nameEl = cell.querySelector('[data-testid="User-Name"] div[dir="auto"] span, [data-testid="User-Name"] span, [dir="auto"] span') || a;
                            const displayName = (nameEl?.textContent || uname).trim();
                            const badgeText = Array.from(cell.querySelectorAll('[data-testid="userFollowIndicator"] span, [data-testid="User-Name"] [dir="auto"] span, [dir="auto"] span'))
                                .map(s => s.textContent?.trim()).filter(Boolean);
                            const followsYou = badgeText.some(t => /Follows you|나를 팔로우 중|나를 팔로우합니다/i.test(t));
                            upsertCollected({ username: uname, displayName, followsYou });
                        });
                    } else if (IS_QUOTES) {
                        const articles = Array.from(root.querySelectorAll('main article[data-testid="tweet"]'));
                        articles.forEach(article => {
                            const a = article.querySelector('[data-testid="User-Name"] a[role="link"][href^="/"]');
                            if (!a) return;
                            const href = a.getAttribute('href') || '';
                            const username = matchUsernameFromHref(href);
                            if (!username) return;
                            const nameEl = a.closest('[data-testid="User-Name"]')?.querySelector('div[dir="auto"] span, span') || a;
                            const displayName = (nameEl?.textContent || a.textContent || username).trim();
                            const badgeText = Array.from(article.querySelectorAll('[data-testid="User-Name"] [dir="auto"] span, [data-testid="userFollowIndicator"] span'))
                                .map(s => s.textContent?.trim()).filter(Boolean);
                            const followsYou = badgeText.some(t => /Follows you|나를 팔로우 중|나를 팔로우합니다/i.test(t));
                            upsertCollected({ username, displayName, followsYou });
                        });
                    } else {
                        const anchors = Array.from(root.querySelectorAll('main a[href^="/"][role="link"]'));
                        anchors.forEach(a => {
                            const href = a.getAttribute('href') || '';
                            const username = matchUsernameFromHref(href);
                            if (!username) return;
                            const displayName = (a.textContent || username).trim();
                            upsertCollected({ username, displayName, followsYou: false });
                        });
                    }
                }
                function findTimeline() {
                    const sections = Array.from(document.querySelectorAll('section[role="region"] div[aria-label]'));
                    const candidates = sections
                        .map(el => ({ el, label: (el.getAttribute('aria-label') || '').toLowerCase() }))
                        .filter(o => o.el)
                        .sort((a, b) => (a.label.includes('timeline') ? -1 : 0) - (b.label.includes('timeline') ? -1 : 0))
                        .map(o => o.el);
                    for (const el of candidates) {
                        const hasRt = el.querySelector('div[data-testid="UserCell"]');
                        const hasQt = el.querySelector('article[data-testid="tweet"]');
                        if (hasRt || hasQt) return el;
                    }
                    return document.querySelector('main[role="main"] div[data-testid="primaryColumn"] section[role="region"] div[aria-label]')
                        || document.scrollingElement
                        || document.body;
                }
                function findEngagementRegion() {
                    const regions = Array.from(document.querySelectorAll('main [role="region"]'));
                    for (const region of regions) {
                        const heading = region.querySelector('h1,h2,h3');
                        const t = (heading?.textContent || '').trim().toLowerCase();
                        if (location.pathname.includes('/retweets') && (/retweet|재게시/.test(t))) return region;
                        if (location.pathname.includes('/quotes') && (/quote|인용/.test(t))) return region;
                    }
                    return null;
                }
                function matchUsernameFromHref(href) {
                    if (!href) return null;
                    const m = href.match(/^\/(?!home$|explore$|settings|compose|messages|notifications|i\/|search$)([A-Za-z0-9_]{1,15})(?:[\/?]|$)/);
                    return m ? m[1] : null;
                }
                async function waitForList(maxMs = 20000) {
                    const start = Date.now();
                    while (Date.now() - start < maxMs) {
                        const timeline = findEngagementRegion() || findTimeline();
                        const hasCells = document.querySelector('div[data-testid="UserCell"], div[data-testid="cellInnerDiv"], button a[href^="/"][role="link"]');
                        const hasQuotes = document.querySelector('article[data-testid="tweet"]');
                        let hasUserAnchors = false;
                        if (timeline) {
                            const anchors = Array.from(timeline.querySelectorAll('a[href^="/"][role="link"]'));
                            hasUserAnchors = anchors.some(a => matchUsernameFromHref(a.getAttribute('href') || ''));
                        }
                        if ((timeline && (hasCells || hasQuotes || hasUserAnchors))) return true;
                        await sleep(300);
                    }
                    return false;
                }
                async function autoScrollUntilSettle(maxMs = SCROLL_MAX_MS) {
                    const start = Date.now();
                    let stable = 0;
                    let lastHeight = 0;
                    let lastCount = 0;
                    let lastScrollTop = -1;
                    function getTimeline() { return findEngagementRegion() || findTimeline() || document.scrollingElement || document.body; }
                    function countItems(scope) {
                        if (!scope) return 0;
                        if (location.pathname.includes('/retweets')) {
                            const cellCount = scope.querySelectorAll('div[data-testid="UserCell"]').length;
                            const anchors = Array.from(scope.querySelectorAll('main a[href^="/"][role="link"]'));
                            const uniq = new Set();
                            for (const a of anchors) {
                                const uname = matchUsernameFromHref(a.getAttribute('href') || '');
                                if (uname) uniq.add(uname.toLowerCase());
                            }
                            return Math.max(cellCount, uniq.size);
                        }
                        if (location.pathname.includes('/quotes')) return scope.querySelectorAll('article[data-testid="tweet"]').length;
                        return scope.querySelectorAll('a[href^="/"][role="link"]').length;
                    }
                    const scrollLastItemIntoView = (scope) => {
                        let last;
                        if (location.pathname.includes('/retweets')) {
                            const nodes = scope.querySelectorAll('button, div[data-testid="UserCell"]');
                            last = nodes[nodes.length - 1];
                        } else if (location.pathname.includes('/quotes')) {
                            const nodes = scope.querySelectorAll('article[data-testid="tweet"]');
                            last = nodes[nodes.length - 1];
                        }
                        if (last && last.scrollIntoView) {
                            try { last.scrollIntoView({ block: 'end' }); } catch {}
                        }
                    };
                    const tryClickShowMore = (scope) => {
                        let clicked = false;
                        const btns = Array.from((scope || document).querySelectorAll('button[role="button"], div[role="button"]'));
                        for (const b of btns) {
                            const t = (b.textContent || '').trim();
                            if (/show more|더 보기|더보기|더 보 기|더 표시|more replies|더 많은 답글/i.test(t)) {
                                try { b.click(); clicked = true; } catch {}
                            }
                        }
                        if (clicked) console.log('[TweetLottery][extractor] clicked show more');
                    };
                    while (Date.now() - start < maxMs) {
                        const timeline = getTimeline();
                        const prevTop = timeline.scrollTop;
                        try { timeline.scrollTop = timeline.scrollHeight; } catch {}
                        try { window.scrollTo(0, document.body.scrollHeight); } catch {}
                        scrollLastItemIntoView(timeline);
                        tryClickShowMore(timeline);
                        try { collectVisible(timeline); } catch {}
                        await sleep(1000);
                        const newHeight = Math.max(document.body.scrollHeight, timeline.scrollHeight || 0);
                        const newCount = countItems(timeline);
                        console.log('[TweetLottery][extractor] scroll', { newHeight, newCount, stable, collected: collected.size });
                        const spinner = document.querySelector('[role="progressbar"], [data-testid="Spinner"]');
                        const moved = timeline.scrollTop !== lastScrollTop && timeline.scrollTop !== prevTop;
                        if ((newHeight <= lastHeight && newCount <= lastCount && !moved)) {
                            stable++;
                        } else {
                            stable = 0;
                        }
                        lastHeight = Math.max(lastHeight, newHeight);
                        lastCount = Math.max(lastCount, newCount);
                        lastScrollTop = timeline.scrollTop;
                        if (stable >= SETTLE_TICKS && !spinner) {
                            console.log('[TweetLottery][extractor] settle');
                            break;
                        }
                    }
                }
                function scrapeUsers() {
                    const users = new Map();
                    const scope = findEngagementRegion() || findTimeline() || document;
                    if (location.pathname.includes('/retweets')) {
                        const cells = Array.from(scope.querySelectorAll('button, div[data-testid="UserCell"], div[data-testid="cellInnerDiv"]'));
                        console.log('[TweetLottery][extractor] retweets scope counts', {
                            cells: cells.length,
                            userCells: scope.querySelectorAll('div[data-testid="UserCell"]').length,
                            cellInnerDiv: scope.querySelectorAll('div[data-testid="cellInnerDiv"]').length
                        });
                        cells.forEach(cell => {
                            const a = cell.querySelector('[data-testid="User-Name"] a[role="link"][href^="/"], a[role="link"][href^="/"]');
                            if (!a) return;
                            const href = a.getAttribute('href') || '';
                            const uname = matchUsernameFromHref(href);
                            if (!uname) return;
                            const nameEl = cell.querySelector('[data-testid="User-Name"] div[dir="auto"] span, [data-testid="User-Name"] span, [dir="auto"] span') || a;
                            const displayName = (nameEl?.textContent || uname).trim();
                            const badgeText = Array.from(cell.querySelectorAll('[data-testid="userFollowIndicator"] span, [data-testid="User-Name"] [dir="auto"] span, [dir="auto"] span'))
                                .map(s => s.textContent?.trim()).filter(Boolean);
                            const followsYou = badgeText.some(t => /Follows you|나를 팔로우 중|나를 팔로우합니다/i.test(t));
                            users.set(uname.toLowerCase(), { username: uname, displayName, followsYou });
                        });
                        if (users.size === 0) {
                            const anchors = Array.from(scope.querySelectorAll('a[href^="/"][role="link"]'));
                            let matched = 0;
                            anchors.forEach(a => {
                                const href = a.getAttribute('href') || '';
                                const uname = matchUsernameFromHref(href);
                                if (!uname) return;
                                matched++;
                                if (users.has(uname.toLowerCase())) return;
                                const container = a.closest('[data-testid="User-Name"]') || a.closest('button, div[data-testid="cellInnerDiv"], div[data-testid="UserCell"], article');
                                const nameEl = container?.querySelector('div[dir="auto"] span, span') || a;
                                const displayName = (nameEl?.textContent || uname).trim();
                                const badgeText = Array.from((container || scope).querySelectorAll('[data-testid="userFollowIndicator"] span'))
                                    .map(s => s.textContent?.trim()).filter(Boolean);
                                const followsYou = badgeText.some(t => /Follows you|나를 팔로우 중|나를 팔로우합니다/i.test(t));
                                users.set(uname.toLowerCase(), { username: uname, displayName, followsYou });
                            });
                            console.log('[TweetLottery][extractor] retweets fallback anchors matched', matched);
                        }
                        console.log('[TweetLottery][extractor] parsed retweets users', users.size);
                    } else if (location.pathname.includes('/quotes')) {
                        const articles = Array.from(scope.querySelectorAll('article[data-testid="tweet"]'));
                        articles.forEach(article => {
                            const a = article.querySelector('[data-testid="User-Name"] a[role="link"][href^="/"]');
                            if (!a) return;
                            const href = a.getAttribute('href') || '';
                            const m = href.match(/^\/(?!home$)([A-Za-z0-9_]{1,15})(?:\?|$|\/)\/?/);
                            if (!m) return;
                            const username = m[1];
                            const nameEl = a.closest('[data-testid="User-Name"]')?.querySelector('div[dir="auto"] span, span');
                            const displayName = (nameEl?.textContent || a.textContent || username).trim();
                            const badgeText = Array.from(article.querySelectorAll('[data-testid="User-Name"] [dir="auto"] span, [data-testid="userFollowIndicator"] span'))
                                .map(s => s.textContent?.trim()).filter(Boolean);
                            const followsYou = badgeText.some(t => /Follows you|나를 팔로우 중|나를 팔로우합니다/i.test(t));
                            users.set(username.toLowerCase(), { username, displayName, followsYou });
                        });
                        console.log('[TweetLottery][extractor] parsed quotes users', users.size);
                    } else {
                        const anchors = Array.from(scope.querySelectorAll('a[href^="/"][role="link"]'));
                        anchors.forEach(a => {
                            const href = a.getAttribute('href') || '';
                            const m = href.match(/^\/(?!home$)([A-Za-z0-9_]{1,15})(?:\?|$|\/)\/?/);
                            if (!m) return;
                            const username = m[1];
                            const displayName = (a.textContent || username).trim();
                            users.set(username.toLowerCase(), { username, displayName, followsYou: false });
                        });
                        console.log('[TweetLottery][extractor] parsed fallback users', users.size);
                    }
                    return Array.from(users.values());
                }
                return waitForList().then(() => autoScrollUntilSettle(SCROLL_MAX_MS)).then(() => {
                    try { collectVisible(document); } catch {}
                    const users = Array.from(collected.values());
                    console.log('[TweetLottery][extractor] done with users', users.length);
                    return { users, errors };
                });
            };

            if (cancelled) return;
            const keepOpenMs = DEBUG ? 1200 : 0;
            const usePopupWindow = true;
            const windowBounds = { width: 900, height: 740 };
            const rt = await openAndCollectWithPolling(retweetsUrl, extractor, (n) => {
                counts.retweets = n;
                try { port.postMessage({ type: 'progress', payload: { stage: 'retweets', retweetsCount: counts.retweets, quotesCount: counts.quotes } }); } catch {}
            }, { usePopupWindow, keepOpenMs, debugName: 'retweets', focused: true, windowBounds });
            if (cancelled) return;
            const qt = await openAndCollectWithPolling(quotesUrl, extractor, (n) => {
                counts.quotes = n;
                try { port.postMessage({ type: 'progress', payload: { stage: 'quotes', retweetsCount: counts.retweets, quotesCount: counts.quotes } }); } catch {}
            }, { usePopupWindow, keepOpenMs, debugName: 'quotes', focused: true, windowBounds });
            if (cancelled) return;

            let combined = uniqueByUsername([...(rt.users || []), ...(qt.users || [])]);
            const beforeExclude = combined.length;
            combined = combined.filter(u => u.username.toLowerCase() !== meta.author.toLowerCase());
            log('PORT:excludeAuthor', { beforeExclude, afterExclude: combined.length, author: meta.author });

            if (followOnly) {
                log('PORT:followOnly:filter:start', { candidates: combined.length });
                const filtered = [];
                for (const u of combined) {
                    try {
                        if (u.followsYou === true) { filtered.push(u); continue; }
                        if (u.followsYou === false) {
                            continue;
                        }
                        if (await isFollowingMe(u.username)) filtered.push(u);
                    } catch (e) {
                        log('PORT:followOnly:check:error', { username: u.username, error: e?.message || String(e) });
                    }
                }
                log('PORT:followOnly:filter:done', { before: combined.length, after: filtered.length });
                combined = filtered;
            }

            const winners = pickRandom(combined, count || 1);
            log('PORT:COLLECT_AND_PICK:done', { totalUnique: combined.length, winners: winners.map(w => w.username) });
            try { port.postMessage({ type: 'done', winners, totalUnique: combined.length, retweetsCount: counts.retweets, quotesCount: counts.quotes }); } catch {}
        } catch (e) {
            log('PORT:COLLECT_AND_PICK:error', e?.message || String(e));
            try { port.postMessage({ type: 'error', error: e?.message || String(e) }); } catch {}
        }
    });
});
