import { openRunReport } from './runReport.js';
import cron from 'node-cron';

const POLAND_TIMEZONE = 'Europe/Warsaw';

class Cron {
	constructor({
		Bitrix,
		Cron: CronClient = cron,
		openReport = openRunReport,
		stuckMinutes = 5
	}) {
		if (!Bitrix) {
			throw new Error('Bitrix client is required');
		}

		this.Bitrix = Bitrix;
		this.openReport = openReport;
		this.Cron = CronClient;
		this.StuckMinutes = stuckMinutes;
	}

	ScheduleRestartStuckBizprocWorkflows() {
		return this.Cron.schedule('0 4,11,19 * * *', async () => {
			console.log('Перезапуск зависших бизнес-процессов в Bitrix24...');
			let journal;
			const record = async (event, fields) => {
				try {
					await journal?.write(event, fields);
				} catch (error) {
					console.error('Ошибка записи отчёта БП', error.code);
				}
			};
			try {
				journal = await this.openReport();
			} catch (error) {
				console.error('Не удалось открыть отчёт БП', error.code);
			}
			try {
				await record('run_started', { stuckMinutes: this.StuckMinutes });
				const report = await this.Bitrix.RestartStuckBizprocWorkflows({
					dryRun: false, record,
					stuckMinutes: this.StuckMinutes
				});
				const totals = {
					найдено: report.total, пропущено: report.skipped.length, остановлено: report.terminated.length,
					запущено: report.started.length, обнаруженоПослеСверки: report.observed.length, ошибок: report.errors.length
				};
				await record('run_finished', totals);
				console.log('Итог перезапуска БП', totals);
				if (report.errors.length) console.error('Частичный сбой перезапуска БП', report.errors);
			}
			catch (error) {
				await record('run_failed', { message: error.message });
				console.error('Перезапуск зависших бизнес-процессов в Bitrix24 провалился:', error);
			}
			finally {
				await journal?.close().catch(error => console.error('Ошибка закрытия отчёта БП', error.code));
			}
		}, {
			timezone: POLAND_TIMEZONE
		});
	}

	ScheduleAll() {
		return [this.ScheduleRestartStuckBizprocWorkflows()];
	}
}

export default Cron;
