import { openReport } from '../../shared/runReport.js';

export function openRunReport(dir = '/var/log/b24-processes/workflow-recovery/') {
	return openReport(dir, 'recovery');
}
