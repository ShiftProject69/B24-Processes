import { stageId, nextStage, isReady } from './queue.js';
import { sourceVersion } from './upload.js';

export const manualStage = 'DT1134_395:UC_WXMD08';
export const states = {
	waiting: 10335, queued: 10337, processing: 10339, retry: 10341, review: 10343, completed: 10345
};

const reasons = {
	OUTPUT_CONFLICT: 'Не удалось безопасно заменить результаты. Проверьте статус карточки и убедитесь, что исходные файлы находятся только в первичном пакете.',
	RESET_FAILED: 'Не удалось подтвердить очистку прежних результатов.',
	SHIFT_JOURNAL_INVALID: 'Не удалось определить анкету SHIFT. Попросите администратора проверить журнал приёма SHIFT.',
	EMPTY_SOURCE: 'В карточке нет исходных документов. Проверьте первичный пакет.',
	ARCHIVE_INVALID: 'Не удалось распаковать архив. Проверьте архив или запросите новую копию.',
	MAIL_INVALID: 'Не удалось разобрать письмо. Проверьте письмо и вложения.',
	INPUT_INVALID: 'Не удалось собрать опись. Проверьте формат и размер вложений.',
	DOCUMENT_UNREADABLE: 'Не удалось прочитать документ. Проверьте файл или запросите читаемую копию.',
	REVIEW_REQUIRED: 'Не удалось однозначно определить тариф. Проверьте документ и расчёт.',
	OPENAI_REJECTED: 'Сервис отклонил запрос. Передайте информацию в поддержку.',
	SOURCE_CHANGED: 'Состав вложений изменился. Сверьте комплект перед повторным запуском.',
	ACCESS_DENIED: 'Нет доступа к сервису. Требуется проверка прав поддержкой. Действия менеджера не требуются.',
	TIMEOUT: 'Время ожидания ответа истекло.',
	RATE_LIMIT: 'Сервис временно ограничил число запросов.',
	SERVICE_UNAVAILABLE: 'Сервис временно недоступен.',
	DOWNLOAD_FAILED: 'Не удалось скачать файл.',
	NOT_READY: 'Изменился статус готовности документов.',
	PUBLICATION_FAILED: 'Не удалось подтвердить публикацию результата.',
	ZIP_NOT_CONFIRMED: 'Не удалось подтвердить загрузку архива.',
	DOCUMENT_NOT_CONFIRMED: 'Не удалось подтвердить загрузку документа.',
	OPENAI_FAILED: 'Не удалось получить ответ сервиса классификации.',
	CARD_READ_FAILED: 'Не удалось прочитать карточку.'
};

export function failureStatus(code, info, retryAt) {
	const label = { source:'Вложение', archive:'ZIP-часть', document:'Документ' }[info.scope];
	const where = label && Number.isSafeInteger(info.position) && info.position > 0
		? label + ' № ' + info.position + '. ' : '';
	const reason = reasons[code] ?? 'Не удалось подтвердить результат обработки.';
	return {
		state: info.review ? 'review' : 'retry',
		progress: info.review ? 'Обработка приостановлена' : 'Ожидание повторной попытки',
		issue: where + reason + (info.review ? ' Автоповторы остановлены.' : ' Сервер повторит попытку автоматически.'),
		retryAt
	};
}

function timestamp(date) {
	return new Date(date).toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

function sameDate(a, b) {
	return b ? Date.parse(a) === Date.parse(b) : !a;
}

// crm.item.update applies the REST user's timezone conversion again for these
// datetime fields. Send the user's wall clock with the portal offset, but
// always verify the original instant on readback.
const userClocks = new WeakMap();
async function dateFields(client, dateStart, updated, retry) {
	const offset = dateStart?.match(/[+-]\d\d:\d\d$/)?.[0];
	if (!offset) return { ufCrm233DfcUpdated: updated, ufCrm233DfcNextRetry: retry };
	let clock = userClocks.get(client);
	if (!clock) {
		const { result } = await client.DoRequest('user.current');
		if (!result.TIME_ZONE) throw new Error('AS:DFC: не задан часовой пояс пользователя Битрикс24');
		clock = new Intl.DateTimeFormat('sv-SE', {
			timeZone: result.TIME_ZONE, year:'numeric', month:'2-digit', day:'2-digit',
			hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'
		});
		userClocks.set(client, clock);
	}
	const encode = value => clock.format(Date.parse(value)).replace(' ', 'T') + offset;
	return { ufCrm233DfcUpdated: encode(updated), ufCrm233DfcNextRetry: retry ? encode(retry) : '' };
}

export function statusWriter(client, id) {
	const target = { entityTypeId: 1134, id };
	const read = () => client.DoRequest('crm.item.get', target);
	return async ({ state, progress, issue = '', retryAt, manual = false }, version) => {
		const expected = manual ? manualStage : state === 'completed' ? nextStage : stageId;
		const destination = state === 'review' ? manualStage : expected;
		const matches = item => Number(item?.id) === id && Number(item.categoryId) === 395 &&
			(version === undefined || sourceVersion(item) === version);
		const { result:{ item:current }, time } = await read();
		if (!matches(current) || current.stageId !== expected) return false;
		if (version !== undefined && !isReady(current, expected)) return false;
		const fields = {
			ufCrm233DfcStatus: states[state],
			ufCrm233DfcProgress: progress,
			ufCrm233DfcUpdated: timestamp(Date.now()),
			ufCrm233DfcNextRetry: retryAt ? timestamp(retryAt) : '',
			ufCrm233DfcIssue: issue
		};
		if (current.stageId === destination && Number(current.ufCrm233DfcStatus) === states[state] &&
			current.ufCrm233DfcProgress === progress && (current.ufCrm233DfcIssue || '') === issue &&
			sameDate(current.ufCrm233DfcNextRetry, fields.ufCrm233DfcNextRetry)) return true;
		if (destination !== expected) fields.stageId = destination;
		const dates = await dateFields(client, time?.date_start, fields.ufCrm233DfcUpdated, fields.ufCrm233DfcNextRetry);
		// A timeout may happen after CRM commits the update. Never blindly replay a transition.
		try {
			await client.DoRequest('crm.item.update', { ...target, fields: { ...fields, ...dates } });
		} catch {
			// Confirm the actual state below, including when the response was lost.
		}
		const { result:{ item } } = await read();
		if (!matches(item) || item.stageId !== destination ||
			Number(item.ufCrm233DfcStatus) !== states[state] || item.ufCrm233DfcProgress !== progress ||
			(item.ufCrm233DfcIssue || '') !== issue ||
			!sameDate(item.ufCrm233DfcUpdated, fields.ufCrm233DfcUpdated) ||
			!sameDate(item.ufCrm233DfcNextRetry, fields.ufCrm233DfcNextRetry)) {
			throw new Error('AS:DFC: обновление состояния не подтверждено');
		}
		return true;
	};
}
