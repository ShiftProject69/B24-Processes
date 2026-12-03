function call(sdk, method, params = {}) {
	return new Promise((resolve, reject) => {
		sdk.callMethod(method, params, result => {
			if (result.error()) reject(new Error('Ошибка Битрикс24 при вызове ' + method));
			else resolve(result.data());
		});
	});
}

export async function registerTab(sdk, handler) {
	const isRegistered = async () => {
		const bindings = await call(sdk, 'placement.get');
		return bindings.some(binding => binding.placement === 'IM_NAVIGATION' && binding.handler === handler);
	};
	if (await isRegistered()) return;
	try {
		await call(sdk, 'placement.bind', {
			PLACEMENT: 'IM_NAVIGATION', TITLE: 'Requests', HANDLER: handler,
			OPTIONS: { iconName: 'fa-comments', role: 'USER', extranet: 'N' }
		});
	} catch (error) {
		// После потери ответа регистрация могла сохраниться на портале.
		if (!await isRegistered()) throw error;
	}
}

function normalizeTitle(value) {
	return value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/g, 'l')
		.trim().replace(/\s+/g, ' ');
}

export async function showFrame({ sdk, location, status, button, filters, search, groups, fetchItem = fetch }) {
	if (location.pathname === '/requests/install') {
		status.textContent = 'Завершите установку, затем откройте настройки приложения, чтобы включить вкладку Requests.';
		button.textContent = 'Завершить установку';
		button.onclick = () => sdk.installFinish();
	} else if (location.pathname === '/requests/admin') {
		const profile = await call(sdk, 'profile');
		if (profile.ADMIN !== true) {
			status.textContent = 'Настройка доступна администратору.';
			return;
		}
		status.textContent = 'Включите вкладку Requests в мессенджере. Доступ сотрудников задаётся в настройках приложения Битрикс24.';
		button.textContent = 'Включить вкладку Requests';
		button.onclick = async () => {
			button.disabled = true;
			try {
				await registerTab(sdk, new URL('/requests/tab', location.origin).href);
				status.textContent = 'Вкладка Requests включена.';
				button.hidden = true;
			} catch {
				status.textContent = 'Не удалось подтвердить регистрацию. Проверьте права приложения и повторите.';
			} finally {
				button.disabled = false;
			}
		};
	} else {
		let selected = 'open';
		let loaded = false;
		let incompleteHistory = false;
		const items = [];
		const labels = Object.fromEntries(Object.entries(groups).map(([key, { filter }]) => [key, filter.textContent]));
		function selectGroup(key) {
			selected = key;
			for (const [name, { filter, list }] of Object.entries(groups)) {
				list.hidden = name !== selected;
				filter.setAttribute('aria-pressed', String(name === selected));
			}
			if (loaded) {
				if (key === 'reply' && incompleteHistory) {
					status.hidden = false;
					status.textContent = 'История части чатов недоступна. Показаны подтверждённые заявки.';
					return;
				}
				status.hidden = groups[key].list.childElementCount > 0;
				status.textContent = search.value.trim() ? 'По вашему запросу в выбранном фильтре заявок нет.' : {
					open: 'Нет доступных открытых заявок.', closed: 'Нет доступных закрытых заявок.',
					reply: 'Нет заявок, которые требуют ответа.'
				}[key];
			}
		}
		function render() {
			const query = normalizeTitle(search.value);
			incompleteHistory = false;
			for (const { list } of Object.values(groups)) list.replaceChildren();
			for (const { title, dialogId, group, needsReply } of items) {
				if (query && !normalizeTitle(title).includes(query)) continue;
				if (needsReply === null) incompleteHistory = true;
				for (const key of needsReply ? [group, 'reply'] : [group]) {
					const { list } = groups[key];
					const row = list.ownerDocument.createElement('button');
					row.type = 'button';
					row.textContent = title;
					row.onclick = () => sdk.im.openMessenger(dialogId);
					list.append(row);
				}
			}
			if (loaded) {
				for (const [key, { filter, list }] of Object.entries(groups)) {
					const partial = key === 'reply' && incompleteHistory;
					filter.textContent = `${labels[key]} (${list.childElementCount}${partial ? '+' : ''})`;
				}
			}
			selectGroup(selected);
		}
		search.oninput = render;
		for (const [key, { filter }] of Object.entries(groups)) filter.onclick = () => selectGroup(key);
		let before;
		do {
			const token = sdk.getAuth()?.access_token;
			if (!token) throw new Error('Откройте вкладку повторно для авторизации.');
			const path = '/requests/items' + (before ? '?before=' + encodeURIComponent(before) : '');
			const response = await fetchItem(path, {
				method: 'POST', credentials: 'omit', headers: { Authorization: 'Bearer ' + token }
			});
			if (!response.ok) {
				if ([401, 403].includes(response.status)) {
					items.length = 0;
					filters.hidden = true;
					for (const { list } of Object.values(groups)) list.replaceChildren();
				}
				status.textContent = [401, 403].includes(response.status)
					? await response.text() : 'Не удалось загрузить весь список. Откройте вкладку повторно.';
				return;
			}
			const { items: pageItems, next } = await response.json();
			items.push(...pageItems);
			loaded = !next;
			render();
			filters.hidden = false;
			if (next && before && Number(next) >= Number(before)) throw new Error('Некорректная страница.');
			before = next;
		} while (before);
		return;
	}
	button.hidden = false;
}

if (typeof window !== 'undefined' && window.parent !== window) {
	const status = document.getElementById('status');
	status.textContent = 'Загрузка…';
	const script = document.createElement('script');
	script.src = 'https://api.bitrix24.com/api/v1/';
	script.onerror = () => { status.textContent = 'Не удалось загрузить библиотеку Битрикс24.'; };
	script.onload = () => {
		window.BX24.init(() => {
			const groups = {};
			for (const key of ['open', 'closed', 'reply']) {
				groups[key] = { filter: document.getElementById(key + '-filter'), list: document.getElementById(key + '-list') };
			}
			showFrame({ sdk: window.BX24, location: window.location, status, button: document.getElementById('action'),
				filters: document.getElementById('filters'), search: document.getElementById('request-search'), groups })
				.catch(() => { status.textContent = 'Не удалось открыть приложение. Проверьте доступ и откройте его повторно.'; });
		});
	};
	document.head.append(script);
}
