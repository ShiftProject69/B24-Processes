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

export async function showFrame({ sdk, location, status, button, list, fetchItem = fetch }) {
	if (location.pathname === '/requests/install') {
		status.textContent = 'Завершите установку, затем откройте доступ к приложению только для Yevgeny Koval.';
		button.textContent = 'Завершить установку';
		button.onclick = () => sdk.installFinish();
	} else if (location.pathname === '/requests/admin') {
		const profile = await call(sdk, 'profile');
		if (profile.ADMIN !== true) {
			status.textContent = 'Настройка доступна администратору.';
			return;
		}
		status.textContent = 'В настройках доступа к приложению выберите только Yevgeny Koval. Затем включите вкладку.';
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
		let before;
		do {
			const token = sdk.getAuth()?.access_token;
			if (!token) throw new Error('Откройте вкладку повторно для авторизации.');
			const path = '/requests/items' + (before ? '?before=' + encodeURIComponent(before) : '');
			const response = await fetchItem(path, {
				method: 'POST', credentials: 'omit', headers: { Authorization: 'Bearer ' + token }
			});
			if (!response.ok) {
				if ([401, 403].includes(response.status)) list.replaceChildren();
				status.textContent = [401, 403].includes(response.status)
					? await response.text() : 'Не удалось загрузить весь список. Откройте вкладку повторно.';
				return;
			}
			const { items, next } = await response.json();
			for (const { title, dialogId } of items) {
				const row = list.ownerDocument.createElement('button');
				row.type = 'button';
				row.textContent = title;
				row.onclick = () => sdk.im.openMessenger(dialogId);
				list.append(row);
			}
			if (next && before && Number(next) >= Number(before)) throw new Error('Некорректная страница.');
			before = next;
		} while (before);
		status.hidden = list.childElementCount > 0;
		if (!status.hidden) status.textContent = 'Нет доступных заявок с чатами, в которых вы участвуете.';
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
			showFrame({ sdk: window.BX24, location: window.location, status, button: document.getElementById('action'), list: document.getElementById('requests') })
				.catch(() => { status.textContent = 'Не удалось открыть приложение. Проверьте доступ и откройте его повторно.'; });
		});
	};
	document.head.append(script);
}
