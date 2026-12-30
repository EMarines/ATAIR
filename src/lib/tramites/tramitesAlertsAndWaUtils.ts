/**
 * Utilidades puras para alertas diarias (Agenda/Pushover) y WhatsApp saliente asistido
 * en ATAIR Trámites 360. Cero imports de `$app/*` o `$env/*` para pruebas en Node (`tsx`).
 */
import { evaluarRequisitosTramite, inferirConfiguracionDesdeExpediente } from './motorRequisitos';
import type {
	ConfiguracionMaestraTramites,
	IntervinienteTramite,
	TramiteExpediente
} from './tramiteTypes';

export const WA_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_STALE_STEP_DAYS = 5;

export interface UnifiedWaWindow {
	open: boolean;
	expiresAtMs: number | null;
	conversationId: string | null;
	remainingMinutes: number;
}

export type TramiteAlertKind =
	| 'doc_vencido'
	| 'doc_por_vencer'
	| 'paso_bloqueado'
	| 'paso_estancado';

export interface TramiteAlertItem {
	tramiteId: string;
	tramiteLabel: string;
	itemId: string;
	kind: TramiteAlertKind;
	severity: 'critica' | 'advertencia';
	titulo: string;
	detalle: string;
	contactId?: string;
}

export function getChihuahuaDateIso(nowMs: number = Date.now()): string {
	return new Intl.DateTimeFormat('en-CA', {
		timeZone: 'America/Chihuahua',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit'
	}).format(new Date(nowMs));
}

export function getChihuahuaToday10AmMs(nowMs: number = Date.now()): number {
	const dateIso = getChihuahuaDateIso(nowMs);
	// Chihuahua opera todo el año en CST (-06:00, sin horario de verano)
	const parsed = Date.parse(`${dateIso}T10:00:00-06:00`);
	return Number.isFinite(parsed) ? parsed : nowMs;
}

function toPositiveMs(raw: unknown): number {
	const n = Number(raw);
	return Number.isFinite(n) && n > 0 ? n : 0;
}

export function computeUnifiedWaWindow(params: {
	contact?: {
		waServiceWindowUntilMs?: number | null;
		waWindowExpiresAtMs?: number | null;
		waLastInboundMs?: number | null;
		lastInboundMs?: number | null;
		waConversationId?: string | null;
	} | null;
	latestBitacoraInbound?: {
		timestampMs?: number | null;
		waConversationId?: string | null;
	} | null;
	nowMs?: number;
}): UnifiedWaWindow {
	const nowMs = params.nowMs ?? Date.now();
	const c = params.contact || {};
	const b = params.latestBitacoraInbound || {};

	const candidates = [
		toPositiveMs(c.waServiceWindowUntilMs),
		toPositiveMs(c.waWindowExpiresAtMs),
		toPositiveMs(c.waLastInboundMs) > 0 ? toPositiveMs(c.waLastInboundMs) + WA_SERVICE_WINDOW_MS : 0,
		toPositiveMs(c.lastInboundMs) > 0 ? toPositiveMs(c.lastInboundMs) + WA_SERVICE_WINDOW_MS : 0,
		toPositiveMs(b.timestampMs) > 0 ? toPositiveMs(b.timestampMs) + WA_SERVICE_WINDOW_MS : 0
	];

	const maxExpires = Math.max(0, ...candidates);
	const expiresAtMs = maxExpires > 0 ? maxExpires : null;
	const open = Boolean(expiresAtMs && expiresAtMs > nowMs);
	const remainingMinutes = open && expiresAtMs ? Math.max(1, Math.ceil((expiresAtMs - nowMs) / 60_000)) : 0;
	const conversationId =
		String(b.waConversationId || c.waConversationId || '').trim() || null;

	return {
		open,
		expiresAtMs,
		conversationId,
		remainingMinutes
	};
}

export function buildWaMeUrl(rawPhone: string, text: string): string {
	let digits = String(rawPhone || '').replace(/\D/g, '');
	if (digits.length === 10) {
		digits = `52${digits}`;
	}
	return `https://wa.me/${digits}?text=${encodeURIComponent(String(text || '').trim())}`;
}

export function buildTramiteWhatsAppDraft(params: {
	tramite: TramiteExpediente;
	interviniente: IntervinienteTramite;
	requisitosPendientes: Array<{ concepto: string; parte: string }>;
}): string {
	const { tramite, interviniente, requisitosPendientes } = params;
	const firstName = String(interviniente.nombre || '')
		.trim()
		.split(/\s+/)[0] || 'hola';
	const expLabel = tramite.folderName || tramite.inmueble?.calle || 'su expediente';

	const rol = interviniente.rol;
	let relevant: Array<{ concepto: string; parte: string }> = [];
	if (rol === 'comprador' || rol === 'conyuge') {
		relevant = requisitosPendientes.filter((r) => r.parte === 'comprador');
	} else if (rol === 'vendedor' || rol === 'coheredero' || rol === 'albacea') {
		relevant = requisitosPendientes.filter((r) => r.parte === 'vendedor' || r.parte === 'inmueble');
	}

	if (relevant.length > 0) {
		const top = relevant.slice(0, 5).map((r) => `• ${r.concepto}`);
		const extra = relevant.length > 5 ? `\n(y ${relevant.length - 5} punto(s) adicional(es))` : '';
		return [
			`Hola ${firstName}, ¿cómo estás? Te escribo de seguimiento del expediente *${expLabel}*.`,
			'',
			'Para poder avanzar, nos faltan estos pendientes:',
			top.join('\n') + extra,
			'',
			'Cuando tengas oportunidad me los puedes enviar por aquí mismo o por correo. ¡Gracias!'
		].join('\n');
	}

	return `Hola ${firstName}, ¿cómo estás? Te escribo para confirmar estatus del expediente *${expLabel}* y ver si hay algún pendiente o fecha estimada para avanzar. ¡Gracias!`;
}

export function evaluateTramiteAlerts(params: {
	tramite: TramiteExpediente;
	configMaestra: ConfiguracionMaestraTramites;
	nowMs?: number;
	todayIso?: string;
	staleDaysThreshold?: number;
}): TramiteAlertItem[] {
	const { tramite, configMaestra } = params;
	const nowMs = params.nowMs ?? Date.now();
	const todayIso = params.todayIso || getChihuahuaDateIso(nowMs);
	const staleDays = params.staleDaysThreshold ?? DEFAULT_STALE_STEP_DAYS;
	const staleMs = staleDays * 86_400_000;

	if ((tramite.estadoGeneral || 'activo') !== 'activo') {
		return [];
	}

	const label = tramite.folderName || tramite.id;
	const primaryContactId =
		tramite.partes?.compradorTitular?.contactId ||
		tramite.partes?.vendedora?.contactId ||
		tramite.intervinientesContactIds?.[0] ||
		undefined;

	const config = inferirConfiguracionDesdeExpediente(tramite);
	const evalRes = evaluarRequisitosTramite(config, tramite, configMaestra);
	const alerts: TramiteAlertItem[] = [];

	// 1. Vigencias documentales
	for (const req of evalRes.requisitos) {
		if (req.tipo !== 'documento' || req.noAplica || req.estadoSistema === 'no_aplica') continue;
		if (req.estadoVigencia === 'vencido') {
			alerts.push({
				tramiteId: tramite.id,
				tramiteLabel: label,
				itemId: `doc_${req.id}`,
				kind: 'doc_vencido',
				severity: 'critica',
				titulo: `Documento vencido: ${req.concepto}`,
				detalle: `Expediente ${label} · Emisión: ${req.fechaEmisionDocumento || 'N/A'}${req.fechaVencimiento ? ` · Vencimiento: ${req.fechaVencimiento}` : ''}. Solicitar actualización.`,
				...(primaryContactId ? { contactId: primaryContactId } : {})
			});
		} else if (req.estadoVigencia === 'por_vencer') {
			alerts.push({
				tramiteId: tramite.id,
				tramiteLabel: label,
				itemId: `doc_${req.id}`,
				kind: 'doc_por_vencer',
				severity: 'advertencia',
				titulo: `Documento por vencer: ${req.concepto}`,
				detalle: `Expediente ${label} · Emisión: ${req.fechaEmisionDocumento || 'N/A'}${req.fechaVencimiento ? ` · Vencimiento: ${req.fechaVencimiento}` : ''}. Programar renovación.`,
				...(primaryContactId ? { contactId: primaryContactId } : {})
			});
		}
	}

	// 2. Pasos bloqueados o estancados
	for (const paso of evalRes.pasos) {
		if (paso.estado === 'completado') continue;

		if (paso.estado === 'bloqueado') {
			const revisionVencida = Boolean(
				!paso.fechaRevisionBloqueo || paso.fechaRevisionBloqueo.slice(0, 10) <= todayIso
			);
			const tiempoExcedido = Boolean(
				paso.estadoActualizadoEn && nowMs - paso.estadoActualizadoEn > staleMs
			);
			if (revisionVencida || tiempoExcedido) {
				alerts.push({
					tramiteId: tramite.id,
					tramiteLabel: label,
					itemId: `paso_${paso.id}`,
					kind: 'paso_bloqueado',
					severity: 'critica',
					titulo: `Paso bloqueado: ${paso.titulo}`,
					detalle: `Expediente ${label} · ${paso.motivoBloqueo || 'Sin motivo registrado'}${paso.fechaRevisionBloqueo ? ` · Revisión: ${paso.fechaRevisionBloqueo}` : ''}.`,
					...(primaryContactId ? { contactId: primaryContactId } : {})
				});
			}
		} else if (paso.estado === 'en_curso') {
			if (paso.estadoActualizadoEn && nowMs - paso.estadoActualizadoEn > staleMs) {
				const dias = Math.floor((nowMs - paso.estadoActualizadoEn) / 86_400_000);
				alerts.push({
					tramiteId: tramite.id,
					tramiteLabel: label,
					itemId: `paso_${paso.id}`,
					kind: 'paso_estancado',
					severity: 'advertencia',
					titulo: `Paso sin avance (${dias}d): ${paso.titulo}`,
					detalle: `Expediente ${label} · Responsable: ${paso.responsable}. Lleva ${dias} días en curso sin actualización.`,
					...(primaryContactId ? { contactId: primaryContactId } : {})
				});
			}
		}
	}

	return alerts;
}

function sanitizeIdSegment(raw: string, maxLen: number): string {
	return (
		String(raw || 'item')
			.replace(/[^a-zA-Z0-9_-]/g, '_')
			.replace(/_+/g, '_')
			.replace(/^_|_$/g, '')
			.slice(0, maxLen) || 'item'
	);
}

export function buildTramiteAlertTodoDoc(
	alert: TramiteAlertItem,
	nowMs: number = Date.now()
): { todoId: string; todo: Record<string, unknown> } {
	const cleanTramite = sanitizeIdSegment(alert.tramiteId, 42);
	const cleanItem = sanitizeIdSegment(alert.itemId, 52);
	const todoId = `tramite_alert_${cleanTramite}_${cleanItem}`.slice(0, 110);

	return {
		todoId,
		todo: {
			id: todoId,
			task: `[Trámite ${alert.tramiteLabel}] ${alert.titulo}`.slice(0, 220),
			notes: alert.detalle.slice(0, 900),
			endTask: getChihuahuaToday10AmMs(nowMs),
			isCompleted: false,
			recurrence: 'NONE',
			source: 'atair_tramites',
			tramiteId: alert.tramiteId,
			...(alert.contactId ? { contactId: alert.contactId } : {}),
			priority: alert.severity === 'critica' ? 'alta' : 'media',
			alertKind: alert.kind,
			createdAt: nowMs,
			updatedAt: nowMs
		}
	};
}

export function shouldSkipExistingAlertTodo(
	existingData: Record<string, unknown> | undefined
): boolean {
	return existingData?.isCompleted === true;
}

export function formatDailyPushoverSummary(alerts: TramiteAlertItem[]): {
	title: string;
	message: string;
} {
	const criticas = alerts.filter((a) => a.severity === 'critica').length;
	const advertencias = alerts.length - criticas;
	const title = `ATAIR Trámites: ${alerts.length} alerta(s) (${criticas} crítica${criticas === 1 ? '' : 's'})`;

	const lines: string[] = [];
	if (advertencias > 0) {
		lines.push(`Resumen: ${criticas} crítica(s), ${advertencias} por revisar.`);
	}

	let totalLen = lines.join('\n').length;
	let omitted = 0;

	for (const a of alerts) {
		const icon = a.severity === 'critica' ? '🔴' : '🟡';
		const line = `${icon} ${a.tramiteLabel}: ${a.titulo}`;
		if (totalLen + line.length + 30 > 950) {
			omitted += 1;
			continue;
		}
		lines.push(line);
		totalLen += line.length + 1;
	}

	if (omitted > 0) {
		lines.push(`...y ${omitted} alerta(s) más en /tramites.`);
	}

	return {
		title: title.slice(0, 120),
		message: lines.join('\n').slice(0, 950)
	};
}
