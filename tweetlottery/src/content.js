(() => {
	const DEBUG = true;
	const log = (...args) => { if (DEBUG) console.log('[TweetLottery][content]', ...args); };
	const EXT_ID = 'tweet-lottery';

	function isTweetDetail() {
		const path = location.pathname.replace(/\/+$/, '');
		// Match exactly /<author>/status/<id> (no /retweets, /quotes, /likes suffix)
		return /^\/[A-Za-z0-9_]{1,15}\/status\/\d+$/.test(path);
	}

	function getTweetMeta() {
		// Robustly extract /<author>/status/<id> even if current path has suffixes like /retweets or /quotes
		const m = location.pathname.match(/^\/(?<author>[A-Za-z0-9_]{1,15})\/status\/(?<id>\d+)/);
		const author = m?.groups?.author || '';
		const id = m?.groups?.id || '';
		const tweetUrl = author && id ? `${location.origin}/${author}/status/${id}` : `${location.origin}${location.pathname}`;
		return { author, id, tweetUrl };
	}

	function ensureContainer() {
		const id = `${EXT_ID}-container`;
		let el = document.getElementById(id);
		if (el) return el;
		el = document.createElement('div');
		el.id = id;
		el.style.position = 'fixed';
		el.style.bottom = '16px';
		el.style.right = '16px';
		el.style.zIndex = '2147483647';
		el.style.background = 'rgba(15,20,25,0.96)';
		el.style.border = '1px solid rgba(255,255,255,0.08)';
		el.style.borderRadius = '12px';
		el.style.padding = '12px';
		el.style.boxShadow = '0 8px 24px rgba(0,0,0,0.25)';
		el.style.color = '#E7E9EA';
		el.style.fontFamily = 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
		el.style.fontSize = '13px';
		el.style.maxWidth = '360px';
		document.body.appendChild(el);
		return el;
	}

	function removeContainer() {
		const id = `${EXT_ID}-container`;
		const el = document.getElementById(id);
		if (el && el.parentNode) el.parentNode.removeChild(el);
	}

	function getLoggedInUsername() {
		const a = document.querySelector('a[data-testid="AppTabBar_Profile_Link"][href^="/"]');
		if (a) {
			const href = a.getAttribute('href') || '';
			const m = href.match(/^\/([A-Za-z0-9_]{1,15})(?:$|\/)/);
			if (m) return m[1];
		}
		return null;
	}

	function safeStorageGet(defaults) {
		return new Promise(resolve => {
			try {
				if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.sync || !chrome.runtime || !chrome.runtime.id) {
					console.warn('[TweetLottery][content] storage:get skipped - runtime invalid');
					resolve(defaults);
					return;
				}
				chrome.storage.sync.get(defaults, (cfg) => {
					if (chrome.runtime && chrome.runtime.lastError) {
						console.warn('[TweetLottery][content] storage:get lastError', chrome.runtime.lastError);
						resolve(defaults);
						return;
					}
					resolve(cfg || defaults);
				});
			} catch (e) {
				console.warn('[TweetLottery][content] storage:get error', e);
				resolve(defaults);
			}
		});
	}

	async function getConfig() {
		const defaults = { owner: '', allowedTweetIds: '', defaultFollowOnly: false };
		const cfg = await safeStorageGet(defaults);
		const allowedSet = new Set(
			(cfg.allowedTweetIds || '')
				.split(',')
				.map(s => s.trim())
				.filter(Boolean)
		);
		return {
			owner: (cfg.owner || '').trim(),
			allowedTweetIds: allowedSet,
			defaultFollowOnly: !!cfg.defaultFollowOnly
		};
	}

	function matchUsernameFromHref(href) {
		if (!href) return null;
		const m = href.match(/^\/(?!home$|explore$|settings|compose|messages|notifications|i\/|search$)([A-Za-z0-9_]{1,15})(?:[\/?]|$)/);
		return m ? m[1] : null;
	}

	function pickRandom(list, n) {
		const arr = [...list];
		for (let i = arr.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[arr[i], arr[j]] = [arr[j], arr[i]];
		}
		return arr.slice(0, n);
	}

	async function collectViaIframe(meta, followOnly) {
		const collected = new Map();
		function upsert(u) {
			if (!u || !u.username) return;
			const k = u.username.toLowerCase();
			const prev = collected.get(k);
			if (prev) collected.set(k, { ...prev, ...u, followsYou: prev.followsYou || u.followsYou || false });
			else collected.set(k, { ...u, followsYou: !!u.followsYou });
		}

		async function createFrame(url) {
			// X는 X-Frame-Options: DENY로 iframe을 차단하므로 즉시 예외 처리합니다.
			throw new Error('iframe_not_allowed');
		}

		async function waitForReady(win, doc, maxMs = 15000) {
			const start = Date.now();
			while (Date.now() - start < maxMs) {
				try {
					if (doc.readyState === 'complete' && doc.querySelector('main')) return true;
				} catch {}
				await new Promise(r => setTimeout(r, 300));
			}
			return false;
		}

		function collectVisible(win, doc, type) {
			if (type === 'retweets') {
				const cells = Array.from(doc.querySelectorAll('main button, main div[data-testid="UserCell"], main div[data-testid="cellInnerDiv"]'));
				cells.forEach(cell => {
					const a = cell.querySelector('[data-testid="User-Name"] a[role="link"][href^="/"], a[role="link"][href^="/"]');
					if (!a) return;
					const uname = matchUsernameFromHref(a.getAttribute('href') || '');
					if (!uname) return;
					const nameEl = cell.querySelector('[data-testid="User-Name"] div[dir="auto"] span, [data-testid="User-Name"] span, [dir="auto"] span') || a;
					const displayName = (nameEl?.textContent || uname).trim();
					const badgeText = Array.from(cell.querySelectorAll('[data-testid="userFollowIndicator"] span, [data-testid="User-Name"] [dir="auto"] span, [dir="auto"] span'))
						.map(s => s.textContent?.trim()).filter(Boolean);
					const followsYou = badgeText.some(t => /Follows you|나를 팔로우 중|나를 팔로우합니다/i.test(t));
					upsert({ username: uname, displayName, followsYou });
				});
			} else {
				const articles = Array.from(doc.querySelectorAll('main article[data-testid="tweet"]'));
				articles.forEach(article => {
					const a = article.querySelector('[data-testid="User-Name"] a[role="link"][href^="/"]');
					if (!a) return;
					const username = matchUsernameFromHref(a.getAttribute('href') || '');
					if (!username) return;
					const nameEl = a.closest('[data-testid="User-Name"]')?.querySelector('div[dir="auto"] span, span') || a;
					const displayName = (nameEl?.textContent || a.textContent || username).trim();
					const badgeText = Array.from(article.querySelectorAll('[data-testid="User-Name"] [dir="auto"] span, [data-testid="userFollowIndicator"] span'))
						.map(s => s.textContent?.trim()).filter(Boolean);
					const followsYou = badgeText.some(t => /Follows you|나를 팔로우 중|나를 팔로우합니다/i.test(t));
					upsert({ username, displayName, followsYou });
				});
			}
		}

		async function scrollAndCollect(url, type) {
			const iframe = await createFrame(url);
			const win = iframe.contentWindow;
			const doc = iframe.contentDocument;
			await waitForReady(win, doc);
			const start = Date.now();
			const maxMs = 180000;
			let stable = 0, lastH = 0, lastC = 0, lastTop = -1;
			while (Date.now() - start < maxMs) {
				try {
					win.scrollTo(0, doc.body.scrollHeight);
				} catch {}
				collectVisible(win, doc, type);
				await new Promise(r => setTimeout(r, 900));
				const h = Math.max(doc.body.scrollHeight, doc.documentElement.scrollHeight || 0);
				const c = collected.size;
				const moved = win.scrollY !== lastTop;
				if (h <= lastH && c <= lastC && !moved) stable++; else stable = 0;
				lastH = Math.max(lastH, h);
				lastC = Math.max(lastC, c);
				lastTop = win.scrollY;
				if (stable >= 10) break;
			}
			try { iframe.remove(); } catch {}
		}

		const retweetsUrl = `${meta.tweetUrl}/retweets`;
		const quotesUrl = `${meta.tweetUrl}/quotes`;
		await scrollAndCollect(retweetsUrl, 'retweets');
		await scrollAndCollect(quotesUrl, 'quotes');

		let arr = Array.from(collected.values());
		arr = arr.filter(u => u.username.toLowerCase() !== meta.author.toLowerCase());
		if (followOnly) arr = arr.filter(u => u.followsYou === true);
		return arr;
	}

	async function render() {
		if (!isTweetDetail()) { log('gate:notTweetDetail', { path: location.pathname }); removeContainer(); return; }
		const meta = getTweetMeta();
		log('meta', meta);
		const cfg = await getConfig();
		log('config', { defaultFollowOnly: cfg.defaultFollowOnly });
		const currentUser = getLoggedInUsername();
		log('currentUser', currentUser);

		// Gate strictly: show only on my own tweet detail page
		if (!currentUser || currentUser.toLowerCase() !== (meta.author || '').toLowerCase()) {
			log('gate:notMyTweet', { currentUser, tweetAuthor: meta.author });
			removeContainer();
			return;
		}

		const root = ensureContainer();
		root.innerHTML = '';
		const title = document.createElement('div');
		title.textContent = `Tweet Lottery: @${meta.author} / ${meta.id}`;
		title.style.fontWeight = '600';
		title.style.marginBottom = '8px';

		const row1 = document.createElement('div');
		row1.style.display = 'flex';
		row1.style.gap = '8px';
		row1.style.alignItems = 'center';

		const numInput = document.createElement('input');
		numInput.type = 'number';
		numInput.min = '1';
		numInput.value = '1';
		numInput.style.width = '72px';
		numInput.title = '추첨 인원 수';

		const followOnlyLabel = document.createElement('label');
		followOnlyLabel.style.display = 'flex';
		followOnlyLabel.style.gap = '6px';
		followOnlyLabel.style.alignItems = 'center';
		const followOnly = document.createElement('input');
		followOnly.type = 'checkbox';
		followOnly.checked = !!cfg.defaultFollowOnly;
		const followOnlyText = document.createElement('span');
		followOnlyText.textContent = '나를 팔로우한 사람만';
		followOnlyLabel.appendChild(followOnly);
		followOnlyLabel.appendChild(followOnlyText);

		row1.appendChild(numInput);
		row1.appendChild(followOnlyLabel);

		const row2 = document.createElement('div');
		row2.style.display = 'flex';
		row2.style.gap = '8px';
		row2.style.marginTop = '8px';

		const pickBtn = document.createElement('button');
		pickBtn.textContent = '리트윗+인용 수집 후 추첨';
		Object.assign(pickBtn.style, {
			background: '#1D9BF0',
			color: '#fff',
			border: 'none',
			borderRadius: '8px',
			padding: '8px 12px',
			cursor: 'pointer'
		});

		const copyBtn = document.createElement('button');
		copyBtn.textContent = '복사';
		Object.assign(copyBtn.style, {
			background: '#273340',
			color: '#E7E9EA',
			border: '1px solid #2f3336',
			borderRadius: '8px',
			padding: '8px 12px',
			cursor: 'pointer'
		});

		const csvBtn = document.createElement('button');
		csvBtn.textContent = 'CSV';
		Object.assign(csvBtn.style, {
			background: '#273340',
			color: '#E7E9EA',
			border: '1px solid #2f3336',
			borderRadius: '8px',
			padding: '8px 12px',
			cursor: 'pointer'
		});

		const status = document.createElement('div');
		status.style.marginTop = '8px';
		status.style.opacity = '0.8';

		row2.appendChild(pickBtn);
		row2.appendChild(copyBtn);
		row2.appendChild(csvBtn);

		const list = document.createElement('div');
		list.style.marginTop = '8px';
		list.style.maxHeight = '220px';
		list.style.overflow = 'auto';
		list.style.borderTop = '1px solid rgba(255,255,255,0.08)';
		list.style.paddingTop = '8px';

		root.appendChild(title);
		root.appendChild(row1);
		root.appendChild(row2);
		root.appendChild(status);
		root.appendChild(list);

		let lastWinners = [];
		log('ui:render', meta);

		pickBtn.addEventListener('click', async () => {
			const count = Math.max(1, parseInt(numInput.value || '1', 10));
			const foll = !!followOnly.checked;
			log('collect:click', { count, followOnly: foll, tweetUrl: meta.tweetUrl });
			pickBtn.disabled = true;
			status.textContent = '수집 중...';
			list.innerHTML = '';
			let done = false;
			let port = null;
			try {
				if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id && chrome.runtime.connect) {
					port = chrome.runtime.connect({ name: 'COLLECT_AND_PICK' });
					port.onMessage.addListener((msg) => {
						if (!msg || !msg.type) return;
						if (msg.type === 'progress') {
							const { retweetsCount = 0, quotesCount = 0 } = msg.payload || {};
							status.textContent = `수집 중... 재게시 ${retweetsCount}명, 인용 ${quotesCount}명`;
						}
						if (msg.type === 'done') {
							done = true;
							const winners = msg.winners || [];
							lastWinners = winners;
							status.textContent = `고유 참여자 ${msg.totalUnique || winners.length}명 (작성자 제외=예)`;
							list.innerHTML = '';
							winners.forEach(w => {
								const item = document.createElement('div');
								item.textContent = `@${w.username} (${w.displayName})`;
								list.appendChild(item);
							});
							try { port.disconnect(); } catch {}
							pickBtn.disabled = false;
						}
						if (msg.type === 'error') {
							done = true;
							status.textContent = '오류: ' + (msg.error || 'unknown');
							try { port.disconnect(); } catch {}
							pickBtn.disabled = false;
						}
					});
					port.onDisconnect.addListener(() => {
						if (!done) {
							status.textContent = '중단됨';
							pickBtn.disabled = false;
						}
					});
					port.postMessage({ type: 'start', payload: { meta, count, followOnly: foll } });
				} else {
					// Fallback: iframe 수집 또는 메시지 방식
					try {
						let participants = await collectViaIframe(meta, foll);
						const winners = pickRandom(participants, count);
						lastWinners = winners;
						status.textContent = `고유 참여자 ${participants.length}명 (작성자 제외=예)`;
						list.innerHTML = '';
						winners.forEach(w => {
							const item = document.createElement('div');
							item.textContent = `@${w.username} (${w.displayName})`;
							list.appendChild(item);
						});
					} catch (e) {
						status.textContent = '오류: ' + (e?.message || String(e));
					}
					pickBtn.disabled = false;
				}
			} catch (e) {
				log('collect:error', e?.message || String(e));
				status.textContent = '오류: ' + (e?.message || String(e));
				pickBtn.disabled = false;
			}
		});

		copyBtn.addEventListener('click', async () => {
			const text = lastWinners.map(w => `@${w.username}\t${w.displayName}`).join('\n');
			try {
				await navigator.clipboard.writeText(text);
				status.textContent = '클립보드에 복사됨';
				setTimeout(() => status.textContent = '', 1200);
				log('copy:ok', { lines: lastWinners.length });
			} catch (e) {
				log('copy:error', e?.message || String(e));
				status.textContent = '복사 실패: ' + (e?.message || String(e));
			}
		});

		csvBtn.addEventListener('click', () => {
			const header = 'username,displayName\n';
			const rows = lastWinners.map(w => `${w.username},"${(w.displayName || '').replace(/"/g, '""')}"`).join('\n');
			const blob = new Blob([header + rows], { type: 'text/csv;charset=utf-8;' });
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = url;
			a.download = `tweet-lottery-${meta.id}.csv`;
			document.body.appendChild(a);
			a.click();
			document.body.removeChild(a);
			URL.revokeObjectURL(url);
			log('csv:downloaded', { file: `tweet-lottery-${meta.id}.csv`, rows: lastWinners.length });
		});
	}

	// Re-render on route changes in SPA
	let lastPath = location.pathname;
	async function onTick() {
		if (location.pathname !== lastPath) {
			log('route:change', { from: lastPath, to: location.pathname });
			lastPath = location.pathname;
			await render();
		}
	}
	setInterval(onTick, 800);
	render();
})();
