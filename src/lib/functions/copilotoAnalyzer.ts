import type { Binnacle } from '$lib/types';
import {
	COLD_OVER2Y_STEP2_WAIT_DAYS,
	E1_E2_MAX_MS,
	E4_MAX_UNANSWERED_SEND_ROUNDS,
	E4_POST_CHECKIN_INACTIVE_DAYS,
	POST_STEP2_INACTIVE_DAYS,
	UNANSWERED_TOUCH_DAYS_TO_INACTIVE,
	classifyInboundStopIntent,
	evaluateColdReactivationState,
	formatPropertyTypePhrase,
	type CopilotoCandidate,
	type CopilotoColdStep,
	type CopilotoE4SaturationStep,
	type CopilotoInactiveTrigger,
	type CopilotoStage,
	type InboundStopIntent
} from './copilotoPlanner';
import { getContactCreatedAtMs } from './contactBadge';
import { getS3ColleagueNotice } from './propertyMatching';

export type CopilotoExecutionType = 'call' | 'whatsapp' | 'e3_form';
export type CopilotoSuggestedStage = 'NONE' | 'E2' | 'E3' | 'E4' | 'PAU' | 'IN';

export const CIA_MAX_WHATSAPP_MESSAGES = 10;
export const CIA_WHATSAPP_MSG_MAX_CHARS = 600;
export const CIA_NOTES_LOOKBACK_DAYS = 90;
export const CIA_MAX_RECENT_NOTES = 10;
export const CIA_NOTE_MAX_CHARS = 400;
export const CIA_MAX_OTHER_TIMELINE_EVENTS = 10;

export interface BinnacleSummary {
	totalEntries: number;
	recentWhatsAppMessages: string[];
	recentNotes: string[];
	notesLookbackDays: number;
	recentTimeline: string[];
	callsWithoutReply: number;
	propertySendsWithoutReply: number;
	lastInboundMs: number | null;
	lastOutboundMs: number | null;
	hoursSinceLastTouch: number | null;
	daysSinceLastTouch: number | null;
	isUnifiedE3Flow: boolean;
	isColdOver180Days: boolean;
	isColdOver2y: boolean;
	coldStep?: CopilotoColdStep;
	inactiveTrigger?: CopilotoInactiveTrigger;
	unansweredOutboundDays: number;
	repliedToStep1: boolean;
	missingProfileFields: string[];
	askIfSellingProperty: boolean;
	shouldSuggestE3Drop: boolean;
	lastInboundText?: string;
	inboundStopIntent?: InboundStopIntent;
	inboundStopReason?: string;
}

export interface CopilotoAnalyzedCard {
	contactId: string;
	fullName: string;
	telephon: string;
	stage: CopilotoStage;
	priority: number;
	taskTitle: string;
	action: string;
	objective: string;
	why: string;
	recommendedExecution: CopilotoExecutionType;
	whatsappDraft: string;
	suggestedStageChange: CopilotoSuggestedStage;
	propertyIds: string[];
	propertyLinks: string[];
	e3FormUrl: string;
	callsWithoutReply: number;
	propertySendsWithoutReply: number;
	usedFallback: boolean;
	isE1Over10Days?: boolean;
	e1Step?: 'send_options' | 'followup_call';
	e2Step?: 'send_options' | 'followup_call';
	missingProfileFields?: string[];
	askIfSellingProperty?: boolean;
	isColdOver180Days?: boolean;
	isColdOver2y?: boolean;
	coldStep?: CopilotoColdStep;
	repliedToStep1?: boolean;
	daysSinceLastTouch?: number | null;
	isE4SaturationCheckIn?: boolean;
	e4SaturationStep?: CopilotoE4SaturationStep;
	daysSinceE4CheckIn?: number | null;
	isPausedCheckIn?: boolean;
	pausedReactivateAt?: number | null;
	inboundStopIntent?: InboundStopIntent;
	inboundStopReason?: string;
	lastInboundText?: string;
	waWindowExpiresAtMs?: number | null;
	lastInboundMs?: number | null;
}

const GEMINI_RESPONSE_SCHEMA = {
	type: 'OBJECT',
	required: [
		'taskTitle',
		'action',
		'objective',
		'why',
		'recommendedExecution',
		'whatsappDraft',
		'suggestedStageChange'
	],
	properties: {
		taskTitle: {
			type: 'STRING',
			description: 'Título breve de 1 línea para la fila de la Agenda (máx 75 caracteres).'
		},
		action: {
			type: 'STRING',
			description: 'Acción concreta que debe ejecutar el asesor hoy.'
		},
		objective: {
			type: 'STRING',
			description: 'Objetivo comercial estratégico detrás de la acción.'
		},
		why: {
			type: 'STRING',
			description: 'Explicación clara del porqué basada en la etapa y la bitácora.'
		},
		recommendedExecution: {
			type: 'STRING',
			enum: ['call', 'whatsapp', 'e3_form'],
			description: 'Canal principal recomendado para ejecutar hoy.'
		},
		whatsappDraft: {
			type: 'STRING',
			description: 'Borrador natural y amable de WhatsApp listo para enviar, incluyendo los links proporcionados.'
		},
		suggestedStageChange: {
			type: 'STRING',
			enum: ['NONE', 'E2', 'E3', 'E4', 'PAU', 'IN'],
			description: 'PAU si el lead pidió pausa/esperar o dijo "ahorita no"; IN si ya resolvió/ya no busca/pide baja o >=6-7d sin respuesta; E3 si E1/E2 acumula >=2 llamadas o >30d sin avanzar; si no, NONE.'
		}
	}
};

function normalizeTextForMatch(raw: unknown): string {
	return String(raw ?? '')
		.toLowerCase()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.trim();
}

function formatBinnacleTimestamp(ms: number): string {
	if (!ms) return 'sin-fecha';
	const parts = new Intl.DateTimeFormat('en-CA', {
		timeZone: 'America/Chihuahua',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		hour12: false
	}).formatToParts(new Date(ms));
	const get = (t: string) => parts.find((p) => p.type === t)?.value || '00';
	return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

function parseBinnacleMs(entry: Binnacle): number {
	const raw = entry as any;
	return getContactCreatedAtMs(raw.date ?? raw.createdAt) ?? 0;
}

function isInboundEntry(entry: Binnacle): boolean {
	if (entry?.direction === 'inbound') return true;
	const act = normalizeTextForMatch(entry.action);
	if (act.includes('sin respuesta') || act.includes('no contesto')) return false;
	return act.includes('whatsapp recibido') || act.includes('respuesta') || act.includes('inbound');
}

function isCallEntry(entry: Binnacle): boolean {
	const raw = entry as any;
	const act = String(entry.action || '').toLowerCase();
	const com = String(entry.comment || raw.content || '').toLowerCase();
	return act.includes('llamada') || act.includes('call') || com.includes('llamada');
}

function isPropertySendEntry(entry: Binnacle): boolean {
	const act = String(entry.action || '').toLowerCase();
	return (
		act.includes('propiedad enviada') ||
		act.includes('propuesta enviada') ||
		act.includes('enviada por whatsapp')
	);
}

function isWhatsAppMessageEntry(entry: Binnacle): boolean {
	const act = normalizeTextForMatch(entry.action);
	const channel = normalizeTextForMatch(entry.channel);
	if (
		isPropertySendEntry(entry) &&
		!act.includes('whatsapp') &&
		entry.direction !== 'inbound' &&
		entry.direction !== 'outbound'
	) {
		return false;
	}
	if (isCallEntry(entry) && !act.includes('whatsapp') && !act.includes('wa ')) {
		return false;
	}
	return (
		entry.direction === 'inbound' ||
		entry.direction === 'outbound' ||
		channel.includes('whatsapp') ||
		act.includes('whatsapp') ||
		act.includes('wa tras llamada') ||
		act.includes('chequeo anti-saturacion') ||
		act.includes('chequeo anti saturacion') ||
		act.includes('chequeo trimestral') ||
		act.includes('reactivacion') ||
		act.includes('formulario e3') ||
		act.includes('respuesta')
	);
}

function isBinnacleNoteEntry(entry: Binnacle): boolean {
	if (isWhatsAppMessageEntry(entry) || isPropertySendEntry(entry)) return false;
	const raw = entry as any;
	const body = String(entry.comment || entry.summary || raw.content || '').trim();
	if (!body) return false;
	const act = normalizeTextForMatch(entry.action || raw.type);
	if (
		act.includes('llamada sin respuesta') ||
		act.includes('cambio de etapa') ||
		act.includes('se agrego') ||
		act.includes('contacto pausado') ||
		act.includes('contacto inactivo') ||
		act.includes('contacto reactivado')
	) {
		return false;
	}
	return (
		act.includes('nota') ||
		act.includes('comentario') ||
		act.includes('observacion') ||
		act.includes('llamada concretada') ||
		act.includes('visita') ||
		act.includes('cita') ||
		act.includes('seguimiento')
	);
}

export function getMissingIdealProfileFields(candidate: CopilotoCandidate): string[] {
	const missing: string[] = [];
	if (!String(candidate.selecTO || '').trim()) missing.push('operación (venta/renta)');
	if (!String(candidate.selecTP || '').trim()) missing.push('tipo de propiedad');
	if (!(Number(candidate.budget || 0) > 0) && !String(candidate.rangeProp || '').trim()) {
		missing.push('presupuesto');
	}
	if (!Array.isArray(candidate.locaProperty) || candidate.locaProperty.length === 0) {
		missing.push('zona');
	}
	const tpLower = String(candidate.selecTP || '').toLowerCase();
	const isLandOrCommercial =
		tpLower.includes('terreno') ||
		tpLower.includes('local') ||
		tpLower.includes('oficina') ||
		tpLower.includes('bodega');
	if (!isLandOrCommercial && !(Number(candidate.numBeds || 0) > 0)) {
		missing.push('recámaras');
	}
	if (!String(candidate.modePay || '').trim()) missing.push('forma de pago');
	return missing;
}

export function hasAlreadyAskedIfSelling(
	candidate: CopilotoCandidate,
	binnacles: Binnacle[] = []
): boolean {
	const chunks: string[] = [String(candidate.notes || '')];
	for (const b of binnacles || []) {
		chunks.push(String(b.action || ''), String(b.comment || (b as any).content || ''));
	}
	const corpus = chunks
		.join(' ')
		.toLowerCase()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '');
	return (
		corpus.includes('vender alguna propiedad') ||
		corpus.includes('propiedad en venta') ||
		corpus.includes('propiedad actual') ||
		corpus.includes('necesitas vender') ||
		corpus.includes('tambien vend')
	);
}

export function summarizeContactBinnacles(
	binnacles: Binnacle[],
	candidate: CopilotoCandidate,
	nowMs: number = Date.now()
): BinnacleSummary {
	const sorted = [...(binnacles || [])].sort((a, b) => parseBinnacleMs(b) - parseBinnacleMs(a));

	let lastInboundMs: number | null = candidate.lastResponseMs ?? null;
	let lastOutboundMs: number | null = candidate.lastContactMs ?? null;
	let latestInboundText = String(candidate.lastInboundText || '').trim();
	let latestInboundTextMs = 0;

	for (const item of sorted) {
		const ms = parseBinnacleMs(item);
		if (!ms) continue;
		if (isInboundEntry(item)) {
			if (!lastInboundMs || ms > lastInboundMs) lastInboundMs = ms;
			if (ms >= latestInboundTextMs) {
				const rawBody = String(item.comment || item.summary || (item as any).content || '').trim();
				if (rawBody) {
					latestInboundTextMs = ms;
					latestInboundText = rawBody;
				}
			}
		} else {
			if (!lastOutboundMs || ms > lastOutboundMs) lastOutboundMs = ms;
		}
	}

	const detectedStop = latestInboundText
		? classifyInboundStopIntent(latestInboundText)
		: { intent: 'none' as InboundStopIntent, reason: '', message: '' };
	const inboundStopIntent: InboundStopIntent =
		candidate.inboundStopIntent && candidate.inboundStopIntent !== 'none'
			? candidate.inboundStopIntent
			: detectedStop.intent;
	const inboundStopReason = candidate.inboundStopReason || detectedStop.reason;
	const hasUnansweredStopReply =
		inboundStopIntent !== 'none' &&
		(Boolean(candidate.inboundStopIntent && candidate.inboundStopIntent !== 'none') ||
			(Boolean(lastInboundMs) && (!lastOutboundMs || (lastInboundMs ?? 0) > (lastOutboundMs ?? 0))));

	const sinceMs = lastInboundMs ?? 0;
	let callsWithoutReply = 0;
	let propertySendsWithoutReply = 0;

	for (const item of sorted) {
		const ms = parseBinnacleMs(item);
		if (sinceMs > 0 && ms > 0 && ms <= sinceMs) continue;
		if (isInboundEntry(item)) continue;
		if (isCallEntry(item)) callsWithoutReply++;
		if (isPropertySendEntry(item)) propertySendsWithoutReply++;
	}

	const latestTouchMs = Math.max(lastInboundMs ?? 0, lastOutboundMs ?? 0, candidate.createdAtMs ?? 0);
	const hoursSinceLastTouch =
		latestTouchMs > 0 ? Math.max(0, Math.round((nowMs - latestTouchMs) / 3600_000)) : null;
	const daysSinceLastTouch =
		latestTouchMs > 0 ? Math.max(0, Math.floor((nowMs - latestTouchMs) / 86_400_000)) : null;

	const isColdEligibleStage =
		candidate.stage === 'E1' || candidate.stage === 'E2' || candidate.stage === 'E3';
	const isOver30Days =
		candidate.createdAtMs !== null && nowMs - candidate.createdAtMs > E1_E2_MAX_MS;
	const isE1OrE2OverLimit =
		(candidate.stage === 'E1' || candidate.stage === 'E2') &&
		(isOver30Days || callsWithoutReply >= 2);
	const forceE3Flow =
		candidate.stage === 'E3' || isE1OrE2OverLimit || Boolean(candidate.coldStep);

	const coldState = isColdEligibleStage
		? evaluateColdReactivationState(
				{
					id: candidate.contactId,
					createdAtMs: candidate.createdAtMs,
					lastContactMs: candidate.lastContactMs,
					lastResponseMs: candidate.lastResponseMs
				},
				sorted,
				[],
				nowMs,
				{ forceE3Flow, isColdOver2y: Boolean(candidate.isColdOver2y) }
			)
		: null;

	let isUnifiedE3Flow = Boolean(coldState?.isUnifiedE3Flow && coldState?.coldStep);
	let isColdOver180Days = Boolean(coldState?.isColdOver180Days && coldState?.coldStep);
	let coldStep: CopilotoColdStep | undefined = coldState?.coldStep ?? candidate.coldStep;
	const inactiveTrigger: CopilotoInactiveTrigger | undefined =
		coldState?.inactiveTrigger ?? candidate.inactiveTrigger;
	const unansweredOutboundDays =
		coldState?.unansweredOutboundDays ?? candidate.unansweredOutboundDays ?? 0;
	let repliedToStep1 = Boolean(coldState?.repliedToStep1 || candidate.repliedToStep1);

	if (isColdEligibleStage && candidate.coldStep && !hasUnansweredStopReply) {
		isUnifiedE3Flow = true;
		if (candidate.isColdOver180Days) isColdOver180Days = true;
	}

	if (hasUnansweredStopReply) {
		isUnifiedE3Flow = false;
		isColdOver180Days = false;
		coldStep = undefined;
		repliedToStep1 = false;
	}

	const completedColdStep2 =
		Boolean(coldState?.lastStep2Ms) &&
		(!lastInboundMs || lastInboundMs <= (coldState?.lastStep2Ms ?? 0));

	const whatsappEntries: Binnacle[] = [];
	for (const item of sorted) {
		if (whatsappEntries.length >= CIA_MAX_WHATSAPP_MESSAGES) break;
		if (isWhatsAppMessageEntry(item)) whatsappEntries.push(item);
	}

	const recentWhatsAppMessages = whatsappEntries.map((item) => {
		const raw = item as any;
		const ms = parseBinnacleMs(item);
		const act = String(item.action || raw.type || 'WhatsApp').replace(/:\s*$/, '').trim();
		const body = String(item.comment || item.summary || raw.content || '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, CIA_WHATSAPP_MSG_MAX_CHARS);
		const dirLabel = isInboundEntry(item) ? 'CLIENTE → NOSOTROS' : 'NOSOTROS → CLIENTE';
		return `[${formatBinnacleTimestamp(ms)}] ${dirLabel} (${act}): ${body || '(sin texto)'}`;
	});

	const allNoteEntries = sorted.filter(isBinnacleNoteEntry);
	const notesCutoffMs = nowMs - CIA_NOTES_LOOKBACK_DAYS * 86_400_000;
	const inWindowNotes = allNoteEntries
		.filter((item) => {
			const ms = parseBinnacleMs(item);
			return ms > 0 && ms >= notesCutoffMs;
		})
		.slice(0, CIA_MAX_RECENT_NOTES);

	const selectedNoteItems: { entry: Binnacle; isHistorical: boolean }[] = inWindowNotes.map((entry) => ({
		entry,
		isHistorical: false
	}));

	if (selectedNoteItems.length < 3) {
		const inWindowSet = new Set<Binnacle>(inWindowNotes);
		const olderNeeded = 3 - selectedNoteItems.length;
		let addedOlder = 0;
		for (const item of allNoteEntries) {
			if (addedOlder >= olderNeeded) break;
			if (inWindowSet.has(item)) continue;
			selectedNoteItems.push({ entry: item, isHistorical: true });
			addedOlder++;
		}
	}

	const recentNotes = selectedNoteItems.map(({ entry, isHistorical }) => {
		const raw = entry as any;
		const ms = parseBinnacleMs(entry);
		const act = String(entry.action || raw.type || 'Nota').replace(/:\s*$/, '').trim();
		const body = String(entry.comment || entry.summary || raw.content || '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, CIA_NOTE_MAX_CHARS);
		return `[${formatBinnacleTimestamp(ms)}] ${act}${isHistorical ? ' (histórica)' : ''}: ${body}`;
	});

	const usedEntries = new Set<Binnacle>([
		...whatsappEntries,
		...selectedNoteItems.map((n) => n.entry)
	]);
	const recentTimeline = sorted
		.filter((item) => !usedEntries.has(item))
		.slice(0, CIA_MAX_OTHER_TIMELINE_EVENTS)
		.map((item) => {
			const raw = item as any;
			const ms = parseBinnacleMs(item);
			const act = String(item.action || raw.type || 'Actividad').replace(/:\s*$/, '').trim();
			const com = String(item.comment || item.summary || raw.content || '')
				.replace(/\s+/g, ' ')
				.trim()
				.slice(0, 180);
			return `[${formatBinnacleTimestamp(ms)}] ${act}${com ? `: ${com}` : ''}`;
		});

	const shouldSuggestE3Drop =
		!hasUnansweredStopReply &&
		(candidate.stage === 'E1' || candidate.stage === 'E2') &&
		coldStep !== 'step1_check' &&
		!repliedToStep1 &&
		(isE1OrE2OverLimit ||
			(callsWithoutReply >= 2 && propertySendsWithoutReply >= 2) ||
			propertySendsWithoutReply >= 5 ||
			completedColdStep2);

	const missingProfileFields = getMissingIdealProfileFields(candidate);
	const askIfSellingProperty =
		!hasUnansweredStopReply &&
		candidate.stage === 'E4' &&
		!hasAlreadyAskedIfSelling(candidate, sorted);

	return {
		totalEntries: sorted.length,
		recentWhatsAppMessages,
		recentNotes,
		notesLookbackDays: CIA_NOTES_LOOKBACK_DAYS,
		recentTimeline,
		callsWithoutReply,
		propertySendsWithoutReply,
		lastInboundMs,
		lastOutboundMs,
		hoursSinceLastTouch,
		daysSinceLastTouch,
		isUnifiedE3Flow,
		isColdOver180Days,
		isColdOver2y: Boolean(candidate.isColdOver2y),
		coldStep,
		inactiveTrigger,
		unansweredOutboundDays,
		repliedToStep1,
		missingProfileFields,
		askIfSellingProperty,
		shouldSuggestE3Drop,
		lastInboundText: latestInboundText,
		inboundStopIntent: hasUnansweredStopReply ? inboundStopIntent : 'none',
		inboundStopReason: hasUnansweredStopReply ? inboundStopReason : ''
	};
}

function getEffectiveBuscarUrl(candidate: CopilotoCandidate): string {
	if (candidate.e3FormUrl) return candidate.e3FormUrl;
	if (!candidate.contactId) return '';
	return `https://matchhome.vercel.app/buscar?c=${encodeURIComponent(candidate.contactId)}`;
}

function ensureRequiredLinksInDraft(
	draft: string,
	candidate: CopilotoCandidate,
	summary?: BinnacleSummary
): string {
	// Regla global (CUALQUIER etapa): si el lead respondió pausa o no buscar, NUNCA adjuntar links ni mensaje
	if (summary?.inboundStopIntent && summary.inboundStopIntent !== 'none') {
		return '';
	}

	// Regla #642/#643 y E4 +6d: tarjetas de depuración a Inactivo (IN) NO llevan mensaje de WhatsApp
	if (
		summary?.coldStep === 'post_step2_inactive' ||
		candidate.e4SaturationStep === 'post_checkin_inactive'
	) {
		return '';
	}

	let text = String(draft || '').trim();
	const effectiveBuscarUrl = getEffectiveBuscarUrl(candidate);

	// Regla #624: recalibración E4 no lleva links de propiedades; en llamada de recalibración conserva /buscar
	if (candidate.stage === 'E4' && candidate.isE4SaturationCheckIn) {
		if (
			candidate.e4SaturationStep === 'recalibration_call' &&
			effectiveBuscarUrl &&
			!text.includes(effectiveBuscarUrl)
		) {
			text = `${text}\n\n${effectiveBuscarUrl}`.trim();
		}
		return text;
	}

	// En Paso 1 de estrategia E3 (sin link) NO debe enviarse link todavía
	if (summary?.isUnifiedE3Flow && summary?.coldStep === 'step1_check') {
		if (effectiveBuscarUrl && text.includes(effectiveBuscarUrl)) {
			text = text.replaceAll(effectiveBuscarUrl, '').replace(/\n{3,}/g, '\n\n').trim();
		}
		return text;
	}

	// En Paso 2 de estrategia E3 SIEMPRE debe incluirse el link literal /buscar?c=...
	if (summary?.isUnifiedE3Flow && summary?.coldStep === 'step2_send_link' && effectiveBuscarUrl) {
		if (!text.includes(effectiveBuscarUrl)) {
			text = `${text}\n\n${effectiveBuscarUrl}`.trim();
		}
		return text;
	}

	if (
		(candidate.stage === 'E4' ||
			(candidate.stage === 'E1' && candidate.e1Step === 'send_options') ||
			(candidate.stage === 'E2' && candidate.e2Step === 'send_options')) &&
		candidate.matchedProperties.length > 0
	) {
		const missingLinks = candidate.matchedProperties
			.map((p) => p.proposalUrl)
			.filter((url) => url && !text.includes(url));
		if (missingLinks.length > 0) {
			text = `${text}\n\n${missingLinks.join('\n')}`.trim();
		}
		const s3Notice = getS3ColleagueNotice(candidate.matchedProperties);
		if (s3Notice && !text.toLowerCase().includes('compañero')) {
			text = `${text}\n\n${s3Notice}`.trim();
		}
	} else if (candidate.stage === 'E3' && effectiveBuscarUrl) {
		if (!text.includes(effectiveBuscarUrl)) {
			text = `${text}\n\n${effectiveBuscarUrl}`.trim();
		}
	}
	return text;
}

export function buildFallbackCopilotoCard(
	candidate: CopilotoCandidate,
	summary: BinnacleSummary
): CopilotoAnalyzedCard {
	const firstName = candidate.name?.trim() || 'Hola';

	// Regla global (CUALQUIER etapa): respuesta negativa o pausa temporal => tarjeta sin link ni borrador automático
	if (summary.inboundStopIntent === 'pause' || summary.inboundStopIntent === 'stop') {
		const isPause = summary.inboundStopIntent === 'pause';
		const quoted = String(summary.lastInboundText || candidate.lastInboundText || '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 140);
		const snippet = quoted ? `"${quoted}"` : '(respuesta negativa/pausa)';
		return {
			contactId: candidate.contactId,
			fullName: candidate.fullName,
			telephon: candidate.telephon,
			stage: candidate.stage,
			priority: candidate.priority,
			taskTitle: `${isPause ? '⏸ Pausar 3m' : '🚫 Inactivar'} · ${candidate.fullName} — ${snippet}`.slice(0, 75),
			action: isPause
				? `No enviar links ni propiedades. Confirmar pausa de 3 meses (Etapa 7 · En Pausa) para ${candidate.fullName} por respuesta ${snippet}.`
				: `No enviar links ni propiedades. Confirmar depuración a Etapa 8 · Inactivo (IN) para ${candidate.fullName} por respuesta ${snippet}.`,
			objective: isPause
				? 'Respetar que por ahora no busca y reprogramar un chequeo respetuoso en 3 meses sin saturar al contacto.'
				: 'Detener el seguimiento inmediatamente y evitar futuros envíos a quien ya resolvió o no desea contacto.',
			why: `Regla global de cualquier etapa: el último mensaje del lead fue ${snippet}. ${summary.inboundStopReason || ''}`.trim(),
			recommendedExecution: 'whatsapp',
			whatsappDraft: '',
			suggestedStageChange: isPause ? 'PAU' : 'IN',
			propertyIds: [],
			propertyLinks: [],
			e3FormUrl: '',
			callsWithoutReply: summary.callsWithoutReply,
			propertySendsWithoutReply: summary.propertySendsWithoutReply,
			usedFallback: true,
			inboundStopIntent: summary.inboundStopIntent,
			inboundStopReason: summary.inboundStopReason,
			lastInboundText: quoted
		};
	}

	const propertyIds = candidate.matchedProperties.map((p) => p.public_id).filter(Boolean);
	const propertyLinks = candidate.matchedProperties.map((p) => p.proposalUrl).filter(Boolean);
	const e3FormUrl =
		summary.isUnifiedE3Flow || summary.isColdOver180Days || candidate.stage === 'E3'
			? getEffectiveBuscarUrl(candidate)
			: candidate.e3FormUrl || '';
	const suggestedStageChange: CopilotoSuggestedStage = summary.shouldSuggestE3Drop ? 'E3' : 'NONE';

	// Chequeo trimestral de contactos PAUSADOS (PAU):
	// Se envía mensaje amable para saber si reinició búsqueda, PERO sigue pausado (isActive=false)
	// a menos que confirme que sí retomó la búsqueda.
	if (candidate.stage === 'PAU' || candidate.isPausedCheckIn) {
		return {
			contactId: candidate.contactId,
			fullName: candidate.fullName,
			telephon: candidate.telephon,
			stage: 'PAU',
			priority: candidate.priority,
			taskTitle: `⏸️ PAU · Confirmar si retomó búsqueda — ${candidate.fullName}`.slice(0, 75),
			action: `Preguntar a ${candidate.fullName} (pausado hace 3 meses) si ya reinició su búsqueda de casa.`,
			objective:
				'Confirmar si volvió a buscar. Permanece pausado (isActive=false) hasta que confirme que sí reinició; si dice que sí, reactivarlo en 1 clic.',
			why: `Contacto en PAUSA ("de momento no") con fecha de chequeo trimestral cumplida. Si no contesta o sigue igual, se reprograma otros 3 meses en pausa sin molestarlo.`,
			recommendedExecution: 'whatsapp',
			whatsappDraft: `Hola ${firstName}, hace unos meses me comentaste que de momento habías pausado tu búsqueda de casa. Solo quería saludarte y saber si ya retomaste el plan o si seguimos en pausa. ¡Sin ningún compromiso!`,
			suggestedStageChange: 'NONE',
			propertyIds: [],
			propertyLinks: [],
			e3FormUrl: getEffectiveBuscarUrl(candidate),
			callsWithoutReply: summary.callsWithoutReply,
			propertySendsWithoutReply: summary.propertySendsWithoutReply,
			usedFallback: true,
			isPausedCheckIn: true,
			pausedReactivateAt: candidate.pausedReactivateAt ?? null,
			daysSinceLastTouch: summary.daysSinceLastTouch
		};
	}

	// Estrategia unificada E3 en 2 pasos (+ depuración IN a los 7 días del Paso 2):
	// Aplica a todo E3, E1/E2 >30d o >=2 llam. sin respuesta, y leads >180d.
	if (
		(summary.isUnifiedE3Flow || summary.isColdOver180Days) &&
		(candidate.stage === 'E1' || candidate.stage === 'E2' || candidate.stage === 'E3')
	) {
		const isOver180 = summary.isColdOver180Days;
		const badgeTag = isOver180 ? `${candidate.stage} (>180d)` : `${candidate.stage}`;
		const daysLabel =
			summary.daysSinceLastTouch !== null
				? `hace ${summary.daysSinceLastTouch} días`
				: 'hace más de 30 días';

		if (summary.coldStep === 'post_step2_inactive') {
			const isTouchLimit = summary.inactiveTrigger === 'unanswered_touches';
			return {
				contactId: candidate.contactId,
				fullName: candidate.fullName,
				telephon: candidate.telephon,
				stage: candidate.stage,
				priority: candidate.priority,
				taskTitle: (isTouchLimit
					? `🚫 ${candidate.stage} · Cambiar a Inactivo (IN) — ${candidate.fullName}`
					: `🚫 ${candidate.stage} · Depurar a Inactivo (IN) — ${candidate.fullName}`
				).slice(0, 75),
				action: `Pasar a ${candidate.fullName} a Etapa 8 · Inactivo (IN). No enviar más mensajes.`,
				objective:
					'Depurar cartera fría sin enviar más mensajes; si más adelante vuelve a escribir o llena el link, se reactiva.',
				why: isTouchLimit
					? `Acumula ${summary.unansweredOutboundDays} días distintos con toques salientes y 0 respuestas (regla >=${UNANSWERED_TOUCH_DAYS_TO_INACTIVE} días). Conviene pasarlo a Inactivo (IN) sin enviar más mensajes.`
					: `Ya pasaron ${POST_STEP2_INACTIVE_DAYS} o más días desde el segundo mensaje con el link /buscar sin respuesta ni registro. Conviene pasarlo a Inactivo (IN) sin enviar más mensajes.`,
				recommendedExecution: 'whatsapp',
				whatsappDraft: '',
				suggestedStageChange: 'IN',
				propertyIds: [],
				propertyLinks: [],
				e3FormUrl,
				callsWithoutReply: summary.callsWithoutReply,
				propertySendsWithoutReply: summary.propertySendsWithoutReply,
				usedFallback: true,
				isColdOver180Days: isOver180,
				isColdOver2y: summary.isColdOver2y,
				coldStep: 'post_step2_inactive',
				repliedToStep1: false,
				daysSinceLastTouch: summary.daysSinceLastTouch
			};
		}

		const isOver2y = summary.isColdOver2y;
		const propPhrase = formatPropertyTypePhrase(candidate.selecTP, candidate.propCont);

		if (summary.coldStep === 'step2_send_link') {
			if (summary.repliedToStep1) {
				return {
					contactId: candidate.contactId,
					fullName: candidate.fullName,
					telephon: candidate.telephon,
					stage: candidate.stage,
					priority: candidate.priority,
					taskTitle: `🔥 ${candidate.stage} · Respondió Paso 1: Enviar link a ${candidate.fullName}`.slice(0, 75),
					action: `¡Reaccionar rápido! ${candidate.fullName} respondió al Paso 1; enviarle ahora el link de nuestra herramienta de búsqueda para promoverlo a E4.`,
					objective:
						'Aprovechar su interés inmediato para que capture en 30 seg qué busca y suba automáticamente a Etapa 4 (E4).',
					why: `El prospecto en ${candidate.stage} contestó tras el Paso 1 de reactivación. Conviene enviarle el link de inmediato.`,
					recommendedExecution: 'whatsapp',
					whatsappDraft: `Hola ${firstName}, ¡qué gusto saludarte! Te envío el link para que nos digas qué características tiene ${isOver2y ? `la propiedad (${propPhrase}) que buscas` : 'la casa de tus sueños'} y poder buscártela:\n\n${e3FormUrl}`,
					suggestedStageChange: 'NONE',
					propertyIds: [],
					propertyLinks: [],
					e3FormUrl,
					callsWithoutReply: summary.callsWithoutReply,
					propertySendsWithoutReply: summary.propertySendsWithoutReply,
					usedFallback: true,
					isColdOver180Days: isOver180,
					isColdOver2y: isOver2y,
					coldStep: 'step2_send_link',
					repliedToStep1: true,
					daysSinceLastTouch: summary.daysSinceLastTouch
				};
			}

			if (isOver2y) {
				return {
					contactId: candidate.contactId,
					fullName: candidate.fullName,
					telephon: candidate.telephon,
					stage: candidate.stage,
					priority: candidate.priority,
					taskTitle: `🔗 >2 años · Paso 2 (${COLD_OVER2Y_STEP2_WAIT_DAYS}d): Link y despedida — ${candidate.fullName}`.slice(0, 75),
					action: `Enviar segundo mensaje (${COLD_OVER2Y_STEP2_WAIT_DAYS} días después) a ${candidate.fullName} con el link del formulario /buscar y despedida a menos que llene el formulario.`,
					objective:
						'Dar última oportunidad práctica con el formulario /buscar y despedirnos respetuosamente; si llena el formulario sube automático a E4, si no, pasará a Inactivo (IN).',
					why: `Contacto >2 años sin contacto: pasaron ${COLD_OVER2Y_STEP2_WAIT_DAYS} o más días desde el Paso 1 sin respuesta. Corresponde despedida cordial con el link del formulario.`,
					recommendedExecution: 'whatsapp',
					whatsappDraft: `Hola ${firstName}, como no recibí respuesta me despido por ahora para no molestarte. Si sigues buscando ${propPhrase}, te dejo este link por si deseas llenar el formulario y con mucho gusto retomamos:\n\n${e3FormUrl}`,
					suggestedStageChange,
					propertyIds: [],
					propertyLinks: [],
					e3FormUrl,
					callsWithoutReply: summary.callsWithoutReply,
					propertySendsWithoutReply: summary.propertySendsWithoutReply,
					usedFallback: true,
					isColdOver180Days: isOver180,
					isColdOver2y: true,
					coldStep: 'step2_send_link',
					repliedToStep1: false,
					daysSinceLastTouch: summary.daysSinceLastTouch
				};
			}

			return {
				contactId: candidate.contactId,
				fullName: candidate.fullName,
				telephon: candidate.telephon,
				stage: candidate.stage,
				priority: candidate.priority,
				taskTitle: `🔗 ${badgeTag} · Paso 2: Enviar link a ${candidate.fullName}`.slice(0, 75),
				action: `Enviar segundo toque (Paso 2) a ${candidate.fullName} con el link de la herramienta de búsqueda rápida.`,
				objective:
					`Segunda oportunidad tras 2 días sin respuesta: si llena el link sube automático a E4; si tampoco responde en ${POST_STEP2_INACTIVE_DAYS} días, pasa a Inactivo (IN).`,
				why: `Lead en ${badgeTag}: pasaron 2 o más días sin respuesta al Paso 1. Se envía el Paso 2 con el link directo.`,
				recommendedExecution: 'whatsapp',
				whatsappDraft: `Hola ${firstName}, te envío el link para que nos digas qué características tiene la casa de tus sueños y poder buscártela:\n\n${e3FormUrl}`,
				suggestedStageChange,
				propertyIds: [],
				propertyLinks: [],
				e3FormUrl,
				callsWithoutReply: summary.callsWithoutReply,
				propertySendsWithoutReply: summary.propertySendsWithoutReply,
				usedFallback: true,
				isColdOver180Days: isOver180,
				isColdOver2y: false,
				coldStep: 'step2_send_link',
				repliedToStep1: false,
				daysSinceLastTouch: summary.daysSinceLastTouch
			};
		}

		// Paso 1 (sin link, esperando respuesta)
		if (isOver2y) {
			return {
				contactId: candidate.contactId,
				fullName: candidate.fullName,
				telephon: candidate.telephon,
				stage: candidate.stage,
				priority: candidate.priority,
				taskTitle: `🕰️ >2 años · Paso 1: Confirmar si busca — ${candidate.fullName}`.slice(0, 75),
				action: `Enviar mensaje inicial por WhatsApp a ${candidate.fullName} preguntando si sigue buscando ${propPhrase} (sin link; en ${COLD_OVER2Y_STEP2_WAIT_DAYS} días sin respuesta se enviará despedida con link).`,
				objective:
					`Validar sin presión si el contacto (>2 años sin contacto) sigue buscando ${propPhrase}. Si responde, enviar link; si no responde en ${COLD_OVER2Y_STEP2_WAIT_DAYS} días, enviar despedida con formulario.`,
				why: `Contacto con más de 2 años sin interacción previa. Regla >2 años: Paso 1 preguntando si sigue buscando ${propPhrase} y, ${COLD_OVER2Y_STEP2_WAIT_DAYS} días después, Paso 2 con link y despedida.`,
				recommendedExecution: 'whatsapp',
				whatsappDraft: `Hola ${firstName}, hace algún tiempo nos contactaste buscando ${propPhrase}, te contacto para saber si sigues buscando.`,
				suggestedStageChange: 'NONE',
				propertyIds: [],
				propertyLinks: [],
				e3FormUrl,
				callsWithoutReply: summary.callsWithoutReply,
				propertySendsWithoutReply: summary.propertySendsWithoutReply,
				usedFallback: true,
				isColdOver180Days: isOver180,
				isColdOver2y: true,
				coldStep: 'step1_check',
				repliedToStep1: false,
				daysSinceLastTouch: summary.daysSinceLastTouch
			};
		}

		const step1Greeting = isOver180
			? `Hola ${firstName}, hace tiempo que no platicamos y quería saber si sigues buscando casa o si ya lograste resolver.`
			: `Hola ${firstName}, seguimos al pendiente de tu búsqueda y quería saber si sigues buscando casa o si ya lograste resolver.`;

		return {
			contactId: candidate.contactId,
			fullName: candidate.fullName,
			telephon: candidate.telephon,
			stage: candidate.stage,
			priority: candidate.priority,
			taskTitle: `${isOver180 ? '❄️' : '🔄'} ${badgeTag} · Paso 1: Confirmar si busca casa — ${candidate.fullName}`.slice(0, 75),
			action: `Preguntar a ${candidate.fullName} si sigue buscando casa y si le interesa nuestra nueva herramienta rápida (Paso 1, sin link).`,
			objective:
				'Tener dos oportunidades: abrir conversación sin presión. Si dice "sí", mandarle rápido el link para subirlo a E4; si no contesta, en 2 días se envía el Paso 2 con el link.',
			why: `Lead en ${badgeTag} (último contacto ${daysLabel}, ${summary.callsWithoutReply} llam. sin respuesta). Por regla E3 unificada se aplica reactivación en 2 pasos (Paso 1 sin link; Paso 2 con link a los 2 días).`,
			recommendedExecution: 'whatsapp',
			whatsappDraft: `${step1Greeting} Si sigues en búsqueda, estrenamos una herramienta rápida (30 seg) donde nos indicas qué necesitas y te enviamos solo opciones nuevas que sí encajen contigo, sin llenarte de mensajes. ¿Te interesa?`,
			suggestedStageChange: 'NONE',
			propertyIds: [],
			propertyLinks: [],
			e3FormUrl,
			callsWithoutReply: summary.callsWithoutReply,
			propertySendsWithoutReply: summary.propertySendsWithoutReply,
			usedFallback: true,
			isColdOver180Days: isOver180,
			isColdOver2y: false,
			coldStep: 'step1_check',
			repliedToStep1: false,
			daysSinceLastTouch: summary.daysSinceLastTouch
		};
	}

	if (candidate.stage === 'E1') {
		const propHint = candidate.propCont ? ` por ${candidate.propCont}` : '';

		if (candidate.isE1Over10Days) {
			if (candidate.e1Step === 'send_options') {
				const linksBlock = propertyLinks.join('\n');
				const optionsCount = candidate.matchedProperties.length;
				const s3Notice = getS3ColleagueNotice(candidate.matchedProperties);
				const s3Block = s3Notice ? `\n\n${s3Notice}` : '';
				return {
					contactId: candidate.contactId,
					fullName: candidate.fullName,
					telephon: candidate.telephon,
					stage: candidate.stage,
					priority: candidate.priority,
					taskTitle: `📲 E1 (>10d) · Enviar opciones en rango a ${candidate.fullName}`.slice(0, 75),
					action: `Enviar por WhatsApp ${optionsCount} opciones en el rango de precio de su propiedad consultada (${candidate.propCont || 'interés'}) a ${candidate.fullName}.`,
					objective:
						'Reactivar el lead con alternativas atractivas en su presupuesto antes de realizar la llamada telefónica.',
					why: `Lead en E1 con más de 10 días desde el primer contacto. Se envían opciones hoy para calentar la relación y llamarle mañana.`,
					recommendedExecution: 'whatsapp',
					whatsappDraft: `Hola ${firstName}, espero que estés muy bien. Te escribo para dar seguimiento a tu interés en ${candidate.propCont || 'nuestra propiedad'}. Seleccioné estas ${optionsCount} opciones similares en ese mismo rango de precio que te pueden interesar:\n\n${linksBlock}${s3Block}\n\n¿Cuál te llama más la atención para agendar una visita?`,
					suggestedStageChange,
					propertyIds,
					propertyLinks,
					e3FormUrl,
					callsWithoutReply: summary.callsWithoutReply,
					propertySendsWithoutReply: summary.propertySendsWithoutReply,
					usedFallback: true,
					isE1Over10Days: true,
					e1Step: 'send_options'
				};
			}

			// e1Step === 'followup_call'
			return {
				contactId: candidate.contactId,
				fullName: candidate.fullName,
				telephon: candidate.telephon,
				stage: candidate.stage,
				priority: candidate.priority,
				taskTitle: `📞 E1 (>10d) · Llamada de seguimiento a ${candidate.fullName}`.slice(0, 75),
				action: `Realizar llamada telefónica de seguimiento tras el envío de opciones en rango de precio.`,
				objective:
					'Conocer sus impresiones sobre las opciones enviadas ayer, resolver dudas y avanzar hacia cita o afinar requerimientos.',
				why: `Lead en E1 (>10d): recientemente se le enviaron opciones afines en su presupuesto; corresponde la llamada de seguimiento.`,
				recommendedExecution: 'call',
				whatsappDraft: `Hola ${firstName}, soy Enrique de Match Home. Te llamé hace un momento para platicar sobre las opciones que te envié y saber qué te parecieron. ¿A qué hora te queda mejor que te marque?`,
				suggestedStageChange,
				propertyIds: [],
				propertyLinks: [],
				e3FormUrl,
				callsWithoutReply: summary.callsWithoutReply,
				propertySendsWithoutReply: summary.propertySendsWithoutReply,
				usedFallback: true,
				isE1Over10Days: true,
				e1Step: 'followup_call'
			};
		}

		// Fresh E1 (<10 días)
		return {
			contactId: candidate.contactId,
			fullName: candidate.fullName,
			telephon: candidate.telephon,
			stage: candidate.stage,
			priority: candidate.priority,
			taskTitle: `📞 E1 · Llamar a ${candidate.fullName}${propHint}`.slice(0, 75),
			action: `Realizar contacto telefónico con ${candidate.fullName}${propHint}.`,
			objective:
				'Si le interesó la propiedad, avanzar hacia cita/venta; si no, hacer empatía y sacar más información de lo que busca sin presionar.',
			why: summary.shouldSuggestE3Drop
				? `En E1 acumula ${summary.callsWithoutReply} llamadas y ${summary.propertySendsWithoutReply} envíos sin respuesta; conviene intentar último contacto o confirmar pase a E3.`
				: `Lead en E1 (prioridad máxima). ${summary.hoursSinceLastTouch !== null ? `Último movimiento hace ~${summary.hoursSinceLastTouch}h.` : 'Requiere atención inmediata para salir rápido de E1.'}`,
			recommendedExecution: 'call',
			whatsappDraft: `Hola ${firstName}, soy Enrique de Match Home. Te marqué hace un momento para ver qué te pareció la opción${propHint} y conocer un poco mejor qué estás buscando para mandarte justo lo que te sirva.`,
			suggestedStageChange,
			propertyIds,
			propertyLinks,
			e3FormUrl,
			callsWithoutReply: summary.callsWithoutReply,
			propertySendsWithoutReply: summary.propertySendsWithoutReply,
			usedFallback: true,
			isE1Over10Days: false
		};
	}

	if (candidate.stage === 'E2') {
		const missingText =
			summary.missingProfileFields.length > 0
				? ` Guía opcional por confirmar: ${summary.missingProfileFields.join(', ')}.`
				: ' Perfil casi completo: validar si ya puede pasar a E4 (Búsqueda Activa).';

		if (candidate.e2Step === 'send_options' && candidate.matchedProperties.length > 0) {
			const count = candidate.matchedProperties.length;
			const linksBlock = propertyLinks.join('\n');
			const s3Notice = getS3ColleagueNotice(candidate.matchedProperties);
			const s3Block = s3Notice ? `\n\n${s3Notice}` : '';
			return {
				contactId: candidate.contactId,
				fullName: candidate.fullName,
				telephon: candidate.telephon,
				stage: candidate.stage,
				priority: candidate.priority,
				taskTitle: `📲 E2 · Enviar ${count} ${count === 1 ? 'opción' : 'opciones'} y perfilar a ${candidate.fullName}`.slice(0, 75),
				action: `Enviar por WhatsApp ${count} ${count === 1 ? 'propiedad compatible' : 'propiedades compatibles'} con lo que comentó ${candidate.fullName}.`,
				objective: `Validar qué le parecen estas opciones y preparar llamada mañana para confirmar detalles.${missingText}`,
				why: `Contacto en E2 (≤30d) con criterios iniciales capturados. Se envían máx. 3 opciones para provocar respuesta y llamada de seguimiento.`,
				recommendedExecution: 'whatsapp',
				whatsappDraft: `Hola ${firstName}, con base en lo que me comentaste te comparto ${count === 1 ? 'esta opción que encaja' : `estas ${count} opciones que encajan`} con tu búsqueda:\n\n${linksBlock}${s3Block}\n\nDime qué te parecen y mañana te marco un momento para afinar detalles.`,
				suggestedStageChange,
				propertyIds,
				propertyLinks,
				e3FormUrl,
				callsWithoutReply: summary.callsWithoutReply,
				propertySendsWithoutReply: summary.propertySendsWithoutReply,
				usedFallback: true,
				e2Step: 'send_options',
				missingProfileFields: summary.missingProfileFields
			};
		}

		return {
			contactId: candidate.contactId,
			fullName: candidate.fullName,
			telephon: candidate.telephon,
			stage: candidate.stage,
			priority: candidate.priority,
			taskTitle: `📞 E2 · Llamar y perfilar a ${candidate.fullName}`.slice(0, 75),
			action: `Llamar a ${candidate.fullName} para saber qué le parecieron las opciones y afinar su búsqueda (colgando si no contesta, enviar WhatsApp).`,
			objective: `Avanzar su perfil hacia E4 (Búsqueda Activa).${missingText}`,
			why: summary.shouldSuggestE3Drop
				? `En E2 suma ${summary.callsWithoutReply} llamadas sin respuesta; candidato a pasar a estrategia E3.`
				: `Sigue en E2 (${summary.totalEntries} registros en bitácora). Si no contesta (máx. 2 llamadas con 1 día de diferencia), enviar WhatsApp al colgar.`,
			recommendedExecution: 'call',
			whatsappDraft: `Hola ${firstName}, soy Enrique de Match Home. Te acabo de marcar para saber qué te parecieron las opciones y afinar mejor lo que buscas. ¿A qué hora te queda bien que platiquemos 2 minutos?`,
			suggestedStageChange,
			propertyIds,
			propertyLinks,
			e3FormUrl,
			callsWithoutReply: summary.callsWithoutReply,
			propertySendsWithoutReply: summary.propertySendsWithoutReply,
			usedFallback: true,
			e2Step: 'followup_call',
			missingProfileFields: summary.missingProfileFields
		};
	}

	if (candidate.stage === 'E4') {
		if (candidate.isE4SaturationCheckIn) {
			const rounds = candidate.unansweredPropertySendRounds ?? E4_MAX_UNANSWERED_SEND_ROUNDS;
			const effectiveBuscar = getEffectiveBuscarUrl(candidate);
			if (candidate.e4SaturationStep === 'post_checkin_inactive') {
				const waitDays = candidate.daysSinceE4CheckIn ?? E4_POST_CHECKIN_INACTIVE_DAYS;
				return {
					contactId: candidate.contactId,
					fullName: candidate.fullName,
					telephon: candidate.telephon,
					stage: candidate.stage,
					priority: candidate.priority,
					taskTitle: `🚫 E4 · Proponer Inactivo (IN) — ${candidate.fullName}`.slice(0, 75),
					action: `Pasar a ${candidate.fullName} a Etapa 8 · Inactivo (IN) (confirmación manual). No enviar más mensajes.`,
					objective:
						'Depurar prospecto E4 sin reacción tras 3 rondas de propiedades, llamada de recalibración y 6 días de espera, sin enviar más mensajes.',
					why: `Acumula ${rounds} rondas de envío de propiedades sin respuesta y pasaron ${waitDays} días desde la llamada/chequeo de recalibración sin reacción. Conviene confirmarlo como Inactivo (IN) o Pausarlo 3 meses.`,
					recommendedExecution: 'whatsapp',
					whatsappDraft: '',
					suggestedStageChange: 'IN',
					propertyIds: [],
					propertyLinks: [],
					e3FormUrl: effectiveBuscar,
					callsWithoutReply: summary.callsWithoutReply,
					propertySendsWithoutReply: summary.propertySendsWithoutReply,
					usedFallback: true,
					isE4SaturationCheckIn: true,
					e4SaturationStep: 'post_checkin_inactive',
					daysSinceE4CheckIn: waitDays,
					askIfSellingProperty: false
				};
			}

			return {
				contactId: candidate.contactId,
				fullName: candidate.fullName,
				telephon: candidate.telephon,
				stage: candidate.stage,
				priority: candidate.priority,
				taskTitle: `📞 E4 · Llamada recalibración — ${candidate.fullName}`.slice(0, 75),
				action: `Llamar a ${candidate.fullName} (${rounds} envíos seguidos sin respuesta) para recalibrar criterios; si no contesta, enviar 1 WhatsApp de cierre respetuoso colgando.`,
				objective:
					'Cambiar de canal tras 3 rondas sin respuesta: si contesta, ajustar búsqueda o definir estatus; si no contesta, enviar 1 solo WhatsApp respetuoso (si no responde en 6 días, se propondrá Inactivo).',
				why: `Acumula ${rounds} días/rondas de envío de propiedades sin respuesta. Por candado anti-saturación E4 se detienen los links y se realiza llamada de recalibración (+1 WA de salida digna solo si no contesta).`,
				recommendedExecution: 'call',
				whatsappDraft: `Hola ${firstName}, te acabo de marcar porque te compartí varias opciones recientemente y no supe si alguna te gustó o si cambiaron tus planes. Para no saturarte con links que no te sirvan, dime si ajustamos zona/presupuesto o puedes actualizar tus criterios aquí:\n\n${effectiveBuscar}\n\nSi no alcanzo a saber de ti en unos días, detengo los envíos para no molestarte. ¡Quedo a la orden!`,
				suggestedStageChange: 'NONE',
				propertyIds: [],
				propertyLinks: [],
				e3FormUrl: effectiveBuscar,
				callsWithoutReply: summary.callsWithoutReply,
				propertySendsWithoutReply: summary.propertySendsWithoutReply,
				usedFallback: true,
				isE4SaturationCheckIn: true,
				e4SaturationStep: 'recalibration_call',
				askIfSellingProperty: false
			};
		}

		const count = candidate.matchedProperties.length;
		const titles = candidate.matchedProperties.map((p) => p.title).slice(0, 3).join(', ');
		const linksBlock = propertyLinks.join('\n');
		const s3Notice = getS3ColleagueNotice(candidate.matchedProperties);
		const s3Block = s3Notice ? `\n\n${s3Notice}` : '';
		const sellPs = summary.askIfSellingProperty
			? '\n\nPor cierto, ¿para esta compra también necesitas vender alguna propiedad actual? Con gusto te apoyamos con eso también.'
			: '';
		return {
			contactId: candidate.contactId,
			fullName: candidate.fullName,
			telephon: candidate.telephon,
			stage: candidate.stage,
			priority: candidate.priority,
			taskTitle: `🏠 E4 · Enviar ${count} ${count === 1 ? 'opción compatible' : 'opciones compatibles'} a ${candidate.fullName}`.slice(0, 75),
			action: `Enviar por WhatsApp ${count} ${count === 1 ? 'propiedad compatible nueva' : 'propiedades compatibles nuevas'} (${titles}) priorizando inventario propio y EB.`,
			objective: summary.askIfSellingProperty
				? 'Nutrir con inventario compatible aún no enviado, provocar cita y detectar si también tiene propiedad en venta.'
				: 'Mantener nutrido al cliente calificado con todo el inventario compatible no enviado y provocar cita.',
			why: `Lead comprometido en E4 con ${count} ${count === 1 ? 'propiedad compatible nueva' : 'propiedades compatibles nuevas'} fuera de su historial enviado.`,
			recommendedExecution: 'whatsapp',
			whatsappDraft: `Hola ${firstName}, te comparto ${count === 1 ? 'esta opción nueva que acaba de entrar y cumple' : `estas ${count} opciones que cumplen`} con lo que buscas:\n\n${linksBlock}${s3Block}\n\n¿Cuál te gustaría que agendemos para visitar?${sellPs}`,
			suggestedStageChange: 'NONE',
			propertyIds,
			propertyLinks,
			e3FormUrl,
			callsWithoutReply: summary.callsWithoutReply,
			propertySendsWithoutReply: summary.propertySendsWithoutReply,
			usedFallback: true,
			askIfSellingProperty: summary.askIfSellingProperty
		};
	}

	// E3
	return {
		contactId: candidate.contactId,
		fullName: candidate.fullName,
		telephon: candidate.telephon,
		stage: 'E3',
		priority: candidate.priority,
		taskTitle: `📝 E3 · Enviar filtro a ${candidate.fullName}`.slice(0, 75),
		action: `Enviar el formulario rápido de búsqueda a ${candidate.fullName} para confirmar si sigue interesado.`,
		objective:
			'Filtrar si quiere seguir recibiendo propiedades; si llena el formulario sube automático a E4, si no, queda inactivo.',
		why: candidate.isColdOver2y
			? 'Lead de más de 2 años en cola de reactivación E3 (una vez atendidos los menores a 2 años).'
			: 'Lead en etapa E3 dentro de la meta diaria de 15 para depurar y trabajar solo con interesados.',
		recommendedExecution: 'e3_form',
		whatsappDraft: `Hola ${firstName}, para seguir enviándote solo propiedades que realmente te interesen y no molestarte con opciones que no buscas, ¿nos ayudas llenando este formulario rápido (30 seg)?\n\n${e3FormUrl}`,
		suggestedStageChange: 'NONE',
		propertyIds,
		propertyLinks,
		e3FormUrl,
		callsWithoutReply: summary.callsWithoutReply,
		propertySendsWithoutReply: summary.propertySendsWithoutReply,
		usedFallback: true
	};
}

export function buildCopilotoPrompt(
	candidate: CopilotoCandidate,
	summary: BinnacleSummary
): string {
	const effectiveBuscarUrl =
		summary.isUnifiedE3Flow ||
		summary.isColdOver180Days ||
		candidate.stage === 'E3' ||
		Boolean(candidate.isE4SaturationCheckIn)
			? getEffectiveBuscarUrl(candidate)
			: candidate.e3FormUrl || '';

	const stageRules: Record<CopilotoStage, string> = {
		E1: candidate.isE1Over10Days
			? candidate.e1Step === 'send_options'
				? 'Etapa E1 (10-30 días - Paso 1: Enviar opciones): el lead tiene entre 10 y 30 días. Hoy corresponde enviarle por WhatsApp 2 a 3 opciones similares en rango (±25%) de la propiedad consultada con sus links exactos para calentar la relación antes de la llamada de mañana.'
				: 'Etapa E1 (10-30 días - Paso 2: Llamada de seguimiento): recientemente se le enviaron opciones similares; hoy corresponde LLAMARLE (E1 siempre es llamada; máx 2 intentos con 1 día de diferencia y colgando enviar WhatsApp si no contesta).'
			: 'Etapa E1 (Primer Contacto reciente <10 días, prioridad máxima): el objetivo es LLAMARLE (E1 siempre es llamada) para hacer empatía, validar qué le pareció la opción consultada o sacar más información; si no contesta, redacta el WhatsApp breve para enviar colgando.',
		E2: candidate.e2Step === 'send_options'
			? `Etapa E2 (Perfilamiento - Envío de opciones): enviar máx 3 propiedades compatibles con sus links exactos y avisar que mañana se le marcará para conocer impresiones. Datos opcionales aún faltantes en ficha: ${summary.missingProfileFields.join(', ') || 'ninguno'}.`
			: `Etapa E2 (Perfilamiento - Llamada): llamar para conocer impresiones de las opciones y recabar datos faltantes (guía NO obligatoria: ${summary.missingProfileFields.join(', ') || 'perfil casi listo'}). Si no contesta, redactar WhatsApp breve para enviar al colgar.`,
		E4: candidate.isE4SaturationCheckIn
			? `REGLA E4 CANDADO ANTI-SATURACIÓN (#624 · LLAMADA DE RECALIBRACIÓN): el prospecto E4 acumula ${candidate.unansweredPropertySendRounds ?? E4_MAX_UNANSWERED_SEND_ROUNDS} envíos de propiedades sin respuesta. DEBES indicar recommendedExecution="call" y suggestedStageChange="NONE", pausando por completo el envío de propiedades (NO incluyas links de propiedades). En whatsappDraft redacta el mensaje único y respetuoso para enviar AL COLGAR si no contesta la llamada: menciona que le acabas de marcar tras compartirle opciones sin saber si alguna encajó, invítalo a ajustar criterios o actualizar su búsqueda incluyendo literalmente el link ${effectiveBuscarUrl} (NO digas "estrenamos herramienta", ya es cliente E4 perfilado), y avísale amablemente que si no responde en unos días detendrás los envíos para no saturarlo.`
			: `Etapa E4 (Búsqueda Activa): enviar las propiedades compatibles proporcionadas (máx 3, priorizando MH → EB → S1 → S2 → S3) con sus links exactos para provocar cita.${summary.askIfSellingProperty ? ' Además, agrega al final una posdata breve y amable preguntando si para esta compra también necesita vender alguna propiedad actual (captación).' : ''}`,
		E3: 'Etapa E3 (Filtro / Reactivación): seguir el flujo unificado en 2 pasos (Paso 1 sin link -> 2 días -> Paso 2 con link /buscar).',
		PAU: 'Etapa PAU (Chequeo Trimestral de Contacto Pausado): hace 3 meses el cliente dijo que de momento no buscaba. Redacta un WhatsApp breve, respetuoso y sin presión preguntando si ya retomó su búsqueda de casa o si seguimos en pausa. NO incluyas links ni presiones; el contacto permanece en pausa a menos que confirme que sí reinició. Canal: whatsapp. suggestedStageChange="NONE".'
	};

	const propPhrase = formatPropertyTypePhrase(candidate.selecTP, candidate.propCont);
	const effectiveStageRule =
		(summary.isUnifiedE3Flow || summary.isColdOver180Days) &&
		(candidate.stage === 'E1' || candidate.stage === 'E2' || candidate.stage === 'E3')
			? summary.coldStep === 'post_step2_inactive'
				? summary.inactiveTrigger === 'unanswered_touches'
					? `REGLA DE DEPURACIÓN A INACTIVO (>=${UNANSWERED_TOUCH_DAYS_TO_INACTIVE} DÍAS DE TOQUES SIN RESPUESTA): pasar a Etapa 8 · Inactivo (IN) sin enviar ningún mensaje (whatsappDraft="").`
					: `REGLA E3 POST-PASO 2 (>=${POST_STEP2_INACTIVE_DAYS} DÍAS SIN RESPUESTA): pasar a Etapa 8 · Inactivo (IN) sin enviar ningún mensaje (whatsappDraft="").`
				: summary.coldStep === 'step2_send_link'
					? summary.repliedToStep1
						? 'REGLA PRIORITARIA E3 - PASO 2 (EL LEAD RESPONDIÓ AL PASO 1): el prospecto acaba de responder al primer mensaje. Hoy debes reaccionar rápido por WhatsApp enviándole el link literal /buscar para que indique qué características busca y poder buscársela (sube automático a E4). Canal: whatsapp.'
						: summary.isColdOver2y
							? `REGLA >2 AÑOS SIN CONTACTO - PASO 2 (${COLD_OVER2Y_STEP2_WAIT_DAYS} DÍAS DESPUÉS): pasaron ${COLD_OVER2Y_STEP2_WAIT_DAYS} o más días desde el Paso 1 sin respuesta. Redacta un WhatsApp breve de despedida cordial con el link literal /buscar por si desea llenar el formulario para que sigamos ayudándole (si no lo llena, queda pendiente de inactivación). Canal: whatsapp.`
							: 'REGLA UNIFICADA E3 (E1/E2/E3) - PASO 2 (TRAS 2 DÍAS SIN RESPUESTA): pasaron 2 o más días desde el Paso 1 sin respuesta. Hoy corresponde el segundo mensaje por WhatsApp enviándole el link literal de la herramienta de búsqueda con tono breve y amable: "Hola [Nombre], te envío el link para que nos digas qué características tiene la casa de tus sueños y poder buscártela" seguido del link exacto. Canal: whatsapp.'
					: summary.isColdOver2y
						? `REGLA >2 AÑOS SIN CONTACTO - PASO 1 (SIN LINK): el contacto tiene más de 2 años sin interacción previa. NO incluyas ningún link. Redacta el WhatsApp cercano siguiendo esta idea literal: "Hola [Nombre], hace algún tiempo nos contactaste buscando ${propPhrase}, te contacto para saber si sigues buscando." Canal: whatsapp. suggestedStageChange="NONE".`
						: `REGLA UNIFICADA E3 (E1/E2/E3) - PASO 1 (SIN LINK): ${summary.isColdOver180Days ? 'el último contacto fue hace más de 180 días' : 'el lead está en estrategia de filtro/reactivación E3 (>30d o >=2 llam. sin respuesta)'}. NO incluyas ningún link en el mensaje. Redacta un WhatsApp natural: saluda (${summary.isColdOver180Days ? 'mencionando que hace tiempo no platican' : 'mencionando que seguimos al pendiente de su búsqueda'}), pregunta si sigue buscando casa o ya logró resolver, comenta que estrenamos una herramienta rápida (30 seg) donde indica qué necesita y le enviamos solo opciones nuevas que sí encajen con él sin llenarlo de mensajes, y cierra preguntando "¿Te interesa?". Canal: whatsapp. suggestedStageChange="NONE".`
			: stageRules[candidate.stage];

	const s3NoticePrompt = getS3ColleagueNotice(candidate.matchedProperties);
	const propsText =
		candidate.matchedProperties.length > 0
			? candidate.matchedProperties
					.map(
						(p, idx) =>
							`${idx + 1}. [${p.public_id}] ${p.title} | $${p.price.toLocaleString('es-MX')} | Zona: ${p.zona || 'Chihuahua'} | Origen: ${p.synergyLevel || p.procedencia || 'MH/EB'} | Link: ${p.proposalUrl}`
					)
					.join('\n')
			: 'Ninguna';

	return `Eres ATAIR Copiloto, asistente estratégico de ventas inmobiliarias en Chihuahua, México.
Analiza al siguiente lead y su bitácora para generar la tarjeta de la Agenda de hoy.

REGLA DE LA ETAPA:
${effectiveStageRule}

DATOS DEL LEAD:
- Nombre: ${candidate.fullName}
- Etapa actual: ${candidate.stage}${summary.isColdOver180Days ? ` (>180 días sin contacto, paso: ${summary.coldStep}${summary.repliedToStep1 ? ', RESPONDIÓ PASO 1' : ''})` : candidate.isColdOver2y ? ' (antigüedad > 2 años)' : candidate.isE1Over10Days ? ` (>10 días, paso: ${candidate.e1Step})` : ''}
- Propiedad de interés inicial: ${candidate.propCont || 'No especificada'}
- Tipo buscado: ${candidate.selecTP || 'No especificado'} | Presupuesto: ${candidate.budget > 0 ? `$${candidate.budget.toLocaleString('es-MX')}` : candidate.rangeProp || 'No especificado'}
- Zonas: ${candidate.locaProperty.join(', ') || 'No especificadas'}

OBSERVACIONES FIJAS DEL CONTACTO (NOTA FIJA — PRIORIDAD ALTA):
${candidate.notes || 'Sin observaciones fijas registradas.'}

MÉTRICAS DE BITÁCORA DESDE ÚLTIMA RESPUESTA:
- Llamadas sin respuesta: ${summary.callsWithoutReply}
- Envíos de propiedades sin respuesta: ${summary.propertySendsWithoutReply}
- Días desde último toque: ${summary.daysSinceLastTouch ?? 'Sin registro'} (${summary.hoursSinceLastTouch ?? 'Sin registro'}h)
- ¿Cumple criterio de caída a E3?: ${summary.shouldSuggestE3Drop ? 'SÍ' : 'NO'}

ÚLTIMOS MENSAJES DE WHATSAPP (HASTA ${CIA_MAX_WHATSAPP_MESSAGES}, ENVIADOS Y RECIBIDOS — MÁS RECIENTE PRIMERO):
${summary.recentWhatsAppMessages.length > 0 ? summary.recentWhatsAppMessages.join('\n') : 'Sin mensajes de WhatsApp registrados en bitácora.'}

NOTAS DE BITÁCORA (ÚLTIMOS ${summary.notesLookbackDays} DÍAS + HISTÓRICAS CLAVE):
${summary.recentNotes.length > 0 ? summary.recentNotes.join('\n') : 'Sin notas registradas en bitácora.'}

OTRA ACTIVIDAD RECIENTE (PROPIEDADES ENVIADAS, LLAMADAS Y CAMBIOS DE ETAPA):
${summary.recentTimeline.length > 0 ? summary.recentTimeline.join('\n') : 'Sin otra actividad reciente.'}

PROPIEDADES COMPATIBLES / RECOMENDADAS (para E4 o E1 >10d):
${propsText}

LINK HERRAMIENTA DE BÚSQUEDA (/buscar):
${summary.coldStep === 'step1_check' ? 'NO INCLUIR EN PASO 1 (reservar para Paso 2 o respuesta positiva)' : effectiveBuscarUrl || 'N/A'}

INSTRUCCIONES DE SALIDA:
- Sé concreto, natural y directo (español de México).
- PROHIBIDO REPETIR MENSAJES YA ENVIADOS: revisa la sección "ÚLTIMOS MENSAJES DE WHATSAPP"; nunca redactes un whatsappDraft igual ni casi idéntico a un mensaje previo (NOSOTROS → CLIENTE). Si ya se intentó un enfoque parecido sin respuesta, cambia el ángulo y la redacción.
- RESPETA OBSERVACIONES FIJAS Y NOTAS: si la NOTA FIJA o las notas de bitácora muestran una preferencia clave (por ejemplo, tipo de inmueble distinto al campo estructurado, requisitos familiares o restricciones), refléjalo explícitamente en "why", "action" y "whatsappDraft".
- CONTINUIDAD CONVERSACIONAL: si el cliente respondió en "ÚLTIMOS MENSAJES DE WHATSAPP" (CLIENTE → NOSOTROS), responde directamente a lo último que comentó.
- REGLA GLOBAL SUPREMA (CUALQUIER ETAPA — E1, E2, E3, E4, PAU): si el último mensaje del cliente dice que por ahora no busca, quiere esperar/pausar, "no gracias", "ahorita no", "ya compré/renté", "ya no busco" o pide no recibir mensajes, PROHIBIDO incluir /buscar o links de propiedades, PROHIBIDO sugerir E4, deja whatsappDraft="" y sugiere suggestedStageChange="PAU" (temporal) o "IN" (definitivo).
- En whatsappDraft: tono cercano, profesional, sin hashtags; si el paso es Paso 1 (>180d) NO incluyas ningún URL ni link; si hay links requeridos (PROPIEDADES o LINK HERRAMIENTA DE BÚSQUEDA en Paso 2 / E3), inclúyelos literalmente sin modificarlos.${s3NoticePrompt ? '\n- Aviso obligatorio de sinergia S3: incluye claramente en el texto que ' + (s3NoticePrompt.includes('algunas') ? 'algunas de estas propiedades son de compañeros con quienes hacemos sinergia.' : 'la(s) propiedad(es) S3 son de compañeros con quienes hacemos sinergia.') : ''}
- Si etapa es E1 o E2 y "¿Cumple criterio de caída a E3?" es SÍ (y NO es Paso 1 >180d), pon suggestedStageChange="E3" y explícalo en "why".`;
}

export async function analyzeCandidateWithGemini(
	candidate: CopilotoCandidate,
	binnacles: Binnacle[],
	apiKey: string,
	fetchFn: typeof fetch = fetch
): Promise<CopilotoAnalyzedCard> {
	const summary = summarizeContactBinnacles(binnacles, candidate);
	const fallback: CopilotoAnalyzedCard = {
		...buildFallbackCopilotoCard(candidate, summary),
		waWindowExpiresAtMs: candidate.waWindowExpiresAtMs ?? null,
		lastInboundMs: summary.lastInboundMs ?? null
	};

	// Regla determinística global (cualquier etapa): respuesta de pausa/rechazo, #642/#643 y E4 +6d salen directas sin LLM ni links
	if (
		(summary.inboundStopIntent && summary.inboundStopIntent !== 'none') ||
		summary.coldStep === 'post_step2_inactive' ||
		candidate.e4SaturationStep === 'post_checkin_inactive'
	) {
		return fallback;
	}

	if (!apiKey) {
		return fallback;
	}

	const prompt = buildCopilotoPrompt(candidate, summary);
	const modelConfigs = [
		{ name: 'gemini-flash-lite-latest', thinkingZero: false },
		{ name: 'gemini-3.5-flash-lite', thinkingZero: false },
		{ name: 'gemini-3.1-flash-lite', thinkingZero: true },
		{ name: 'gemini-3.5-flash', thinkingZero: false }
	];

	for (const model of modelConfigs) {
		try {
			const genConfig: Record<string, any> = {
				temperature: 0.35,
				maxOutputTokens: 900,
				responseMimeType: 'application/json',
				responseSchema: GEMINI_RESPONSE_SCHEMA
			};
			if (model.thinkingZero) {
				genConfig.thinkingConfig = { thinkingBudget: 0 };
			}

			const response = await fetchFn(
				`https://generativelanguage.googleapis.com/v1beta/models/${model.name}:generateContent?key=${apiKey}`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						contents: [{ parts: [{ text: prompt }] }],
						generationConfig: genConfig
					}),
					signal: AbortSignal.timeout(10000)
				}
			);

			if (!response.ok) continue;

			const data = await response.json();
			const rawText = data?.candidates?.[0]?.content?.parts?.find((p: any) => p?.text)?.text || '';
			if (!rawText) continue;

			const parsed = JSON.parse(rawText);
			const execType: CopilotoExecutionType =
				parsed.recommendedExecution === 'call' ||
				parsed.recommendedExecution === 'whatsapp' ||
				parsed.recommendedExecution === 'e3_form'
					? parsed.recommendedExecution
					: fallback.recommendedExecution;

			const suggestedStage: CopilotoSuggestedStage =
				parsed.suggestedStageChange === 'E2' ||
				parsed.suggestedStageChange === 'E3' ||
				parsed.suggestedStageChange === 'E4' ||
				parsed.suggestedStageChange === 'PAU' ||
				parsed.suggestedStageChange === 'IN' ||
				parsed.suggestedStageChange === 'NONE'
					? parsed.suggestedStageChange
					: fallback.suggestedStageChange;

			const isE4RecalibrationCall =
				candidate.stage === 'E4' &&
				Boolean(candidate.isE4SaturationCheckIn) &&
				candidate.e4SaturationStep === 'recalibration_call';

			const isStopOrPauseByModel = suggestedStage === 'PAU' || suggestedStage === 'IN';
			const rawModelDraft = String(parsed.whatsappDraft || (isStopOrPauseByModel ? '' : fallback.whatsappDraft));
			const safeDraft = isStopOrPauseByModel
				? rawModelDraft.replace(/https?:\/\/\S+/gi, '').replace(/\n{3,}/g, '\n\n').trim()
				: ensureRequiredLinksInDraft(rawModelDraft, candidate, summary);

			return {
				...fallback,
				taskTitle: String(parsed.taskTitle || fallback.taskTitle).trim().slice(0, 85),
				action: String(parsed.action || fallback.action).trim(),
				objective: String(parsed.objective || fallback.objective).trim(),
				why: String(parsed.why || fallback.why).trim(),
				recommendedExecution: isE4RecalibrationCall ? 'call' : execType,
				whatsappDraft: safeDraft,
				suggestedStageChange:
					summary.coldStep === 'step1_check' || isE4RecalibrationCall
						? 'NONE'
						: suggestedStage,
				...(isStopOrPauseByModel ? { propertyIds: [], propertyLinks: [], e3FormUrl: '' } : {}),
				usedFallback: false
			};
		} catch {
			// Intentar siguiente modelo o fallback determinístico
		}
	}

	return fallback;
}
