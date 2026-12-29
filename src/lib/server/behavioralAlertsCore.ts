import type { Contact, Property } from '$lib/types';
import { getContactCreatedAtMs } from '$lib/functions/contactBadge';
import { getChihuahuaDateKey } from '$lib/functions/copilotoPlanner';
import { formatZona } from '$lib/functions/tagConverters';
import { getProposalUrl } from '$lib/functions/urlUtils';
import {
	evaluateEvaContactEligibility,
	resolvePushoverPriorityForChihuahua
} from '$lib/server/evaRespondCore';

export const REOPEN_MIN_GAP_MS = 120_000; // 2 minutos para ignorar F5 / recargas rápidas
export const DORMANT_THRESHOLD_MS = 3 * 86_400_000; // 3 días sin interacción
export const BEHAVIORAL_ALERT_COOLDOWN_MS = 6 * 3600_000; // máx. 1 alerta por contacto cada 6h

export type BehavioralAlertReason = 'reopen' | 'dormant_revival';
export type BehavioralAlertReasonKey = 'reopen' | 'dormant_revival' | 'reopen_and_dormant';

export interface BehavioralViewState {
	viewsByProperty: Record<
		string,
		{ count: number; firstViewedAtMs: number; lastViewedAtMs: number }
	>;
	lastAlertAtMs?: number;
	lastAlertPropertyId?: string;
	lastAlertReason?: BehavioralAlertReasonKey;
}

export interface BehavioralEvaluationResult {
	eligible: boolean;
	badge: string;
	ineligibleReason?: string;
	isDuplicateReload: boolean;
	shouldAlert: boolean;
	cooldownActive: boolean;
	reasons: BehavioralAlertReason[];
	alertReasonKey?: BehavioralAlertReasonKey;
	propertyKey: string;
	viewCount: number;
	daysDormant: number;
	pushoverPriority: -1 | 0;
	isQuietHours: boolean;
	nextBehavioralState: BehavioralViewState;
}

export function sanitizePropertyMapKey(rawId: string): string {
	return String(rawId || '')
		.trim()
		.toUpperCase()
		.replace(/[./#[\]*]/g, '_')
		.slice(0, 64);
}

/**
 * Evalúa si la apertura de una ficha personalizada en `matchhome.vercel.app`
 * amerita alerta de comportamiento (reapertura >=2 o lead dormido >=3 días).
 */
export function evaluateBehavioralProposalView(params: {
	contact: Partial<Contact> | null | undefined;
	propertyId: string;
	nowMs?: number;
}): BehavioralEvaluationResult {
	const nowMs = params.nowMs ?? Date.now();
	const propertyKey = sanitizePropertyMapKey(params.propertyId);
	const eligibility = evaluateEvaContactEligibility(params.contact);

	const rawState = params.contact?.behavioralAlerts || {};
	const currentViews =
		rawState.viewsByProperty && typeof rawState.viewsByProperty === 'object'
			? { ...rawState.viewsByProperty }
			: {};
	const prevEntry = currentViews[propertyKey];

	const quietCheck = resolvePushoverPriorityForChihuahua(0, nowMs);
	const pushoverPriority: -1 | 0 = quietCheck.isQuietHours ? -1 : 0;

	const baseState: BehavioralViewState = {
		viewsByProperty: currentViews,
		...(typeof rawState.lastAlertAtMs === 'number' ? { lastAlertAtMs: rawState.lastAlertAtMs } : {}),
		...(rawState.lastAlertPropertyId ? { lastAlertPropertyId: rawState.lastAlertPropertyId } : {}),
		...(rawState.lastAlertReason ? { lastAlertReason: rawState.lastAlertReason } : {})
	};

	if (!eligibility.eligible) {
		return {
			eligible: false,
			badge: eligibility.badge,
			ineligibleReason: eligibility.reason,
			isDuplicateReload: false,
			shouldAlert: false,
			cooldownActive: false,
			reasons: [],
			propertyKey,
			viewCount: prevEntry?.count ?? 0,
			daysDormant: 0,
			pushoverPriority,
			isQuietHours: quietCheck.isQuietHours,
			nextBehavioralState: baseState
		};
	}

	if (prevEntry && prevEntry.lastViewedAtMs > 0 && nowMs - prevEntry.lastViewedAtMs < REOPEN_MIN_GAP_MS) {
		return {
			eligible: true,
			badge: eligibility.badge,
			isDuplicateReload: true,
			shouldAlert: false,
			cooldownActive: false,
			reasons: [],
			propertyKey,
			viewCount: prevEntry.count,
			daysDormant: 0,
			pushoverPriority,
			isQuietHours: quietCheck.isQuietHours,
			nextBehavioralState: baseState
		};
	}

	const nextCount = (prevEntry?.count ?? 0) + 1;
	const firstViewedAtMs = prevEntry?.firstViewedAtMs || nowMs;
	currentViews[propertyKey] = {
		count: nextCount,
		firstViewedAtMs,
		lastViewedAtMs: nowMs
	};

	const lastInteractionMs = Math.max(
		getContactCreatedAtMs(params.contact?.lastResponse) ?? 0,
		getContactCreatedAtMs(params.contact?.lastContact) ?? 0,
		getContactCreatedAtMs(params.contact?.createdAt) ?? 0
	);
	const elapsedDormantMs = lastInteractionMs > 0 ? Math.max(0, nowMs - lastInteractionMs) : 0;
	const daysDormant = lastInteractionMs > 0 ? Math.floor(elapsedDormantMs / 86_400_000) : 0;

	const reasons: BehavioralAlertReason[] = [];
	if (nextCount >= 2) reasons.push('reopen');
	if (lastInteractionMs > 0 && elapsedDormantMs >= DORMANT_THRESHOLD_MS) {
		reasons.push('dormant_revival');
	}

	let alertReasonKey: BehavioralAlertReasonKey | undefined;
	if (reasons.includes('reopen') && reasons.includes('dormant_revival')) {
		alertReasonKey = 'reopen_and_dormant';
	} else if (reasons.includes('reopen')) {
		alertReasonKey = 'reopen';
	} else if (reasons.includes('dormant_revival')) {
		alertReasonKey = 'dormant_revival';
	}

	const lastAlertAtMs = typeof rawState.lastAlertAtMs === 'number' ? rawState.lastAlertAtMs : 0;
	const cooldownActive =
		lastAlertAtMs > 0 && nowMs - lastAlertAtMs < BEHAVIORAL_ALERT_COOLDOWN_MS;
	const shouldAlert = Boolean(alertReasonKey) && !cooldownActive;

	const nextBehavioralState: BehavioralViewState = {
		viewsByProperty: currentViews,
		...(shouldAlert
			? {
					lastAlertAtMs: nowMs,
					lastAlertPropertyId: propertyKey,
					lastAlertReason: alertReasonKey
				}
			: {
					...(lastAlertAtMs > 0 ? { lastAlertAtMs } : {}),
					...(rawState.lastAlertPropertyId ? { lastAlertPropertyId: rawState.lastAlertPropertyId } : {}),
					...(rawState.lastAlertReason ? { lastAlertReason: rawState.lastAlertReason } : {})
				})
	};

	return {
		eligible: true,
		badge: eligibility.badge,
		isDuplicateReload: false,
		shouldAlert,
		cooldownActive,
		reasons,
		alertReasonKey,
		propertyKey,
		viewCount: nextCount,
		daysDormant,
		pushoverPriority,
		isQuietHours: quietCheck.isQuietHours,
		nextBehavioralState
	};
}

function resolveSafeZone(property: Partial<Property> | null | undefined, propertyKey: string): string {
	if (!property) return propertyKey;
	return String(
		property.colonia ||
			(Array.isArray(property.locaProperty) && property.locaProperty[0]) ||
			formatZona(property) ||
			propertyKey
	)
		.replace(/,?\s*Chihuahua,?\s*Chihuahua/gi, '')
		.trim();
}

/**
 * Mensaje natural anti-invasivo: jamás menciona que vimos cuándo abrió el enlace.
 */
export function buildBehavioralAntiCreepyDraft(params: {
	contactName: string;
	propertyZone?: string;
}): string {
	const firstName = String(params.contactName || '').trim().split(/\s+/)[0];
	const greeting = firstName && firstName.toLowerCase() !== 'lead' ? `Hola ${firstName}` : 'Hola';
	const ref = params.propertyZone ? `la opción de ${params.propertyZone}` : 'las opciones que te enviamos';
	return `${greeting}, ¿cómo vas? Me acordé de ti con ${ref}; ¿te gustaría que agendemos visita o prefieres ver algo parecido?`;
}

export function buildBehavioralPushoverPayload(params: {
	contactId: string;
	contact: Partial<Contact>;
	property: Partial<Property> | null;
	propertyId: string;
	evalResult: BehavioralEvaluationResult;
}): {
	title: string;
	message: string;
	priority: -1 | 0;
	url: string;
	urlTitle: string;
} {
	const contactName =
		`${params.contact.name || ''} ${params.contact.lastname || ''}`.trim() || 'Lead Match Home';
	const phone = String(params.contact.telephon || (params.contact as any).phone || 'Sin tel');
	const zone = resolveSafeZone(params.property, params.evalResult.propertyKey);
	const budgetNum = Number(params.contact.budget || 0);
	const budgetTxt =
		budgetNum > 0 ? `$${new Intl.NumberFormat('es-MX').format(budgetNum)}` : 'Sin presupuesto';

	let title: string;
	if (params.evalResult.alertReasonKey === 'reopen_and_dormant') {
		title = `🔥 Reabrió + Dormido · ${contactName}`;
	} else if (params.evalResult.alertReasonKey === 'reopen') {
		title = `🔥 Reapertura · ${contactName}`;
	} else {
		title = `🔥 Lead dormido volvió · ${contactName}`;
	}

	const signals: string[] = [];
	if (params.evalResult.reasons.includes('reopen')) {
		signals.push(`Vista #${params.evalResult.viewCount}`);
	}
	if (params.evalResult.reasons.includes('dormant_revival')) {
		signals.push(`Llevaba ${params.evalResult.daysDormant}d sin actividad`);
	}

	const lines = [
		`${contactName} (${params.evalResult.badge}) · ${phone}`,
		`Señal: ${signals.join(' · ')}`,
		`Propiedad: ${params.evalResult.propertyKey} (${zone})`,
		`Perfil: ${budgetTxt}${params.contact.modePay ? ` | ${params.contact.modePay}` : ''}`,
		params.evalResult.isQuietHours ? 'Silenciado por horario nocturno (21–08h).' : 'Momento ideal para marcarle o mandarle WA.'
	];

	return {
		title,
		message: lines.join('\n'),
		priority: params.evalResult.pushoverPriority,
		url: `https://atair.vercel.app/contact/${params.contactId}`,
		urlTitle: 'Abrir ficha en ATAIR'
	};
}

export function buildBehavioralUrgentTodo(params: {
	contactId: string;
	contact: Partial<Contact>;
	property: Partial<Property> | null;
	propertyId: string;
	evalResult: BehavioralEvaluationResult;
	nowMs?: number;
}): { taskId: string; todo: Record<string, unknown> } {
	const nowMs = params.nowMs ?? Date.now();
	const runDate = getChihuahuaDateKey(nowMs);
	const taskId = `hot_view_${params.contactId}_${runDate}`;
	const contactName =
		`${params.contact.name || ''} ${params.contact.lastname || ''}`.trim() || 'Lead Match Home';
	const phone = String(params.contact.telephon || (params.contact as any).phone || '');
	const zone = resolveSafeZone(params.property, params.evalResult.propertyKey);
	const whatsappDraft = buildBehavioralAntiCreepyDraft({
		contactName,
		propertyZone: zone !== params.evalResult.propertyKey ? zone : ''
	});
	const proposalUrl = getProposalUrl(params.evalResult.propertyKey, { id: params.contactId });

	const reasonLabel =
		params.evalResult.alertReasonKey === 'reopen_and_dormant'
			? `Reabrió ${params.evalResult.propertyKey} (vista #${params.evalResult.viewCount}) tras ${params.evalResult.daysDormant}d sin actividad`
			: params.evalResult.alertReasonKey === 'reopen'
				? `Reabrió ${params.evalResult.propertyKey} (vista #${params.evalResult.viewCount})`
				: `Abrió ${params.evalResult.propertyKey} tras ${params.evalResult.daysDormant}d sin actividad`;

	return {
		taskId,
		todo: {
			id: taskId,
			task: `🔥 Seguimiento caliente: ${contactName} (${params.evalResult.propertyKey})`,
			endTask: nowMs,
			timeTask: 'AHORA',
			timeString: 'AHORA',
			notes: `${reasonLabel}. Sugerencia: llamar o mandar el borrador natural sin mencionar que vimos la apertura.`,
			isCompleted: false,
			createdAt: nowMs,
			contactId: params.contactId,
			type: 'ATAIR Copiloto',
			source: 'atair_copiloto',
			user: '',
			recurrence: 'NONE',
			completedAt: null,
			plazaId: params.contact.plazaId || 'chihuahua',
			associatedId: params.contact.associatedId ?? null,
			actorType: 'system',
			actorId: 'behavioral_alerts',
			copilotoMeta: {
				contactId: params.contactId,
				fullName: contactName,
				telephon: phone,
				stage: params.evalResult.badge,
				priority: 100,
				runDate,
				action: reasonLabel,
				objective: 'Aprovechar interés activo con llamada o mensaje natural.',
				why: reasonLabel,
				recommendedExecution: 'call',
				whatsappDraft,
				suggestedStageChange: 'NONE',
				propertyIds: [params.evalResult.propertyKey],
				propertyLinks: [proposalUrl],
				proposedClose: false
			}
		}
	};
}
