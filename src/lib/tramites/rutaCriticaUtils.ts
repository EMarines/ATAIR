import type {
	ConfiguracionTramite,
	PasoTramite,
	TramiteExpediente
} from './tramiteTypes';

export interface GanttBarLayout {
	paso: PasoTramite;
	startDay: number;
	durationDays: number;
	leftPct: number;
	widthPct: number;
	isCriticalBottleneck: boolean;
}

export interface GanttLayoutResult {
	minDateIso: string;
	maxDateIso: string;
	totalDays: number;
	todayOffsetPct: number | null;
	bottleneckPaso: PasoTramite | null;
	bars: GanttBarLayout[];
}

export interface HonorarioResumen {
	tipo: 'fijo' | 'porcentaje';
	monto: number;
	porcentaje: number;
	etiqueta: string;
}

const DAY_MS = 1000 * 60 * 60 * 24;

function parseIsoUtc(raw?: string): number | null {
	if (!raw || !/^\d{4}-\d{2}-\d{2}/.test(raw)) return null;
	const ms = Date.parse(`${raw.slice(0, 10)}T00:00:00Z`);
	return Number.isNaN(ms) ? null : ms;
}

function msToIso(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Calcula geometría proporcional del diagrama Gantt para los pasos de ruta crítica
 * y determina el cuello de botella actual (bloqueado > en_curso > pendiente).
 */
export function computeGanttLayout(
	pasos: PasoTramite[],
	fechaBaseIso?: string,
	todayIso: string = new Date().toISOString().slice(0, 10)
): GanttLayoutResult {
	const baseMs = parseIsoUtc(fechaBaseIso) ?? parseIsoUtc(todayIso) ?? Date.now();
	const todayMs = parseIsoUtc(todayIso) ?? Date.now();

	const bottleneckPaso =
		pasos.find((p) => p.estado === 'bloqueado') ||
		pasos.find((p) => p.estado === 'en_curso') ||
		pasos.find((p) => p.estado === 'pendiente') ||
		null;

	if (pasos.length === 0) {
		return {
			minDateIso: msToIso(baseMs),
			maxDateIso: msToIso(baseMs + 14 * DAY_MS),
			totalDays: 14,
			todayOffsetPct: null,
			bottleneckPaso: null,
			bars: []
		};
	}

	let cursorMs = baseMs;
	const spans = pasos.map((p) => {
		const durDays = Math.max(1, Number(p.duracionEstimadaDias || 1));
		const startMs = parseIsoUtc(p.fechaInicio) ?? cursorMs;
		const endMsRaw = parseIsoUtc(p.fechaEstimada) ?? startMs + durDays * DAY_MS;
		const endMs = endMsRaw > startMs ? endMsRaw : startMs + durDays * DAY_MS;
		cursorMs = Math.max(cursorMs, endMs);
		return { paso: p, startMs, endMs, durDays };
	});

	const minMs = Math.min(...spans.map((s) => s.startMs));
	const rawMaxMs = Math.max(...spans.map((s) => s.endMs));
	const totalDays = Math.max(14, Math.ceil((rawMaxMs - minMs) / DAY_MS));
	const maxMs = minMs + totalDays * DAY_MS;

	let todayOffsetPct: number | null = null;
	if (todayMs >= minMs && todayMs <= maxMs) {
		todayOffsetPct = Math.max(0, Math.min(100, ((todayMs - minMs) / (totalDays * DAY_MS)) * 100));
	}

	const bars: GanttBarLayout[] = spans.map(({ paso, startMs, endMs, durDays }) => {
		const startDay = Math.max(0, Math.round((startMs - minMs) / DAY_MS));
		const spanDays = Math.max(1, Math.round((endMs - startMs) / DAY_MS) || durDays);
		const rawLeft = (startDay / totalDays) * 100;
		const rawWidth = Math.max(4, (spanDays / totalDays) * 100);
		const leftPct = Math.max(0, Math.min(96, rawLeft));
		const widthPct = Math.max(4, Math.min(100 - leftPct, rawWidth));
		return {
			paso,
			startDay,
			durationDays: spanDays,
			leftPct,
			widthPct,
			isCriticalBottleneck: Boolean(bottleneckPaso && paso.id === bottleneckPaso.id)
		};
	});

	return {
		minDateIso: msToIso(minMs),
		maxDateIso: msToIso(maxMs),
		totalDays,
		todayOffsetPct,
		bottleneckPaso,
		bars
	};
}

/**
 * Resuelve el esquema de honorarios/comisión del trámite soportando honorario fijo (gestoría)
 * o comisión porcentual sobre el precio pactado.
 */
export function calcularHonorarioTramite(
	financiero: Partial<TramiteExpediente['financiero']> | undefined,
	config?: Partial<ConfiguracionTramite>
): HonorarioResumen {
	const esFijo =
		financiero?.tipoHonorario === 'fijo' || Boolean(config?.esGestoriaHonorarioFijo);

	if (esFijo) {
		const monto = Number(
			financiero?.honorarioFijo !== undefined
				? financiero.honorarioFijo
				: financiero?.comisionInmobiliariaPactada || 0
		);
		return {
			tipo: 'fijo',
			monto: Number.isFinite(monto) ? monto : 0,
			porcentaje: 0,
			etiqueta: 'Honorario fijo de gestoría'
		};
	}

	const pct = Number(financiero?.porcentajeComisionInmobiliaria ?? 4);
	const precio = Number(financiero?.precioPactado || financiero?.rentaMensual || 0);
	const monto =
		Number(financiero?.comisionInmobiliariaPactada || 0) > 0
			? Number(financiero?.comisionInmobiliariaPactada || 0)
			: Math.round(precio * (pct / 100));

	return {
		tipo: 'porcentaje',
		monto: Number.isFinite(monto) ? monto : 0,
		porcentaje: Number.isFinite(pct) ? pct : 0,
		etiqueta: `Comisión inmobiliaria (${pct}%)`
	};
}
