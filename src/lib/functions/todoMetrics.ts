const CHIHUAHUA_TZ = 'America/Chihuahua';

export interface CompletedTasksStats {
	today: number;
	thisWeek: number;
	thisMonth: number;
	total: number;
}

export function isIgnoredTodoTitle(rawTitle?: string | null): boolean {
	if (!rawTitle) return false;
	const s = String(rawTitle).trim().toLowerCase();
	return (
		s.startsWith('día especial de') ||
		s.startsWith('dia especial de') ||
		s.startsWith('cumpleaños de') ||
		s.startsWith('cumpleanos de') ||
		s.includes('feliz cumpleaños') ||
		s.includes('feliz cumpleanos') ||
		s.startsWith('aniversario de')
	);
}

export function parseTodoTimestampMs(raw: any): number | null {
	if (raw === undefined || raw === null || raw === '') return null;
	if (typeof raw === 'number' && Number.isFinite(raw)) {
		if (raw <= 0) return null;
		return raw < 1e11 ? raw * 1000 : raw;
	}
	if (typeof raw === 'object') {
		if (typeof raw.toMillis === 'function') {
			const ms = raw.toMillis();
			return Number.isFinite(ms) && ms > 0 ? ms : null;
		}
		if (typeof raw.seconds === 'number') {
			return raw.seconds > 0 ? raw.seconds * 1000 : null;
		}
	}
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (!trimmed) return null;
		if (/^\d+(\.\d+)?$/.test(trimmed)) {
			const num = Number(trimmed);
			return num > 0 ? (num < 1e11 ? num * 1000 : num) : null;
		}
		const parsed = Date.parse(trimmed);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
	}
	return null;
}

export function getChihuahuaDateKey(ms: number): string {
	return new Intl.DateTimeFormat('en-CA', {
		timeZone: CHIHUAHUA_TZ,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit'
	}).format(new Date(ms));
}

/**
 * Obtiene la fecha real de finalización de la tarea (`completedAt` o respaldo legado `updatedAt`).
 * Nunca utiliza `endTask` (fecha programada), evitando inflar el conteo diario cuando se completa hoy una tarea atrasada o viceversa.
 */
export function getTodoCompletedMs(todo: any): number | null {
	if (!todo?.isCompleted) return null;
	return parseTodoTimestampMs(todo.completedAt) ?? parseTodoTimestampMs(todo.updatedAt) ?? null;
}

export function isTodoCompletedToday(todo: any, nowMs: number = Date.now()): boolean {
	const ms = getTodoCompletedMs(todo);
	if (ms === null) return false;
	return getChihuahuaDateKey(ms) === getChihuahuaDateKey(nowMs);
}

function getMondayKeyFromDateKey(dateKey: string): string {
	const [y, m, d] = dateKey.split('-').map(Number);
	const noonUtcMs = Date.UTC(y, m - 1, d, 12, 0, 0);
	const utcDate = new Date(noonUtcMs);
	const dayOfWeek = (utcDate.getUTCDay() + 6) % 7; // Lunes = 0 .. Domingo = 6
	const monday = new Date(noonUtcMs - dayOfWeek * 86_400_000);
	return monday.toISOString().slice(0, 10);
}

export function computeCompletedTasksStats(
	todos: any[],
	nowMs: number = Date.now()
): CompletedTasksStats {
	const todayKey = getChihuahuaDateKey(nowMs);
	const monthPrefix = todayKey.slice(0, 7);
	const weekStartKey = getMondayKeyFromDateKey(todayKey);

	let today = 0;
	let thisWeek = 0;
	let thisMonth = 0;
	let total = 0;

	for (const t of todos || []) {
		if (!t?.isCompleted || isIgnoredTodoTitle(t?.task)) continue;
		total++;
		const ms = getTodoCompletedMs(t);
		if (ms === null) continue;
		const key = getChihuahuaDateKey(ms);
		if (key === todayKey) today++;
		if (key >= weekStartKey && key <= todayKey) thisWeek++;
		if (key.startsWith(monthPrefix) && key <= todayKey) thisMonth++;
	}

	return { today, thisWeek, thisMonth, total };
}
