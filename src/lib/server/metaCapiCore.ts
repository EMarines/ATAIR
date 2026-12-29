import type { Contact } from '$lib/types';
import { evaluateEvaContactEligibility } from '$lib/server/evaRespondCore';

export const CAPI_ATTRIBUTION_WINDOW_MS = 7 * 86_400_000; // Ventana estricta Meta CTWA: 7 días

/**
 * Allowlist oficial de eventos Meta Business Messaging (WhatsApp).
 * Nota: `Schedule` es rechazado por Meta con error 2804066 en `business_messaging`.
 */
export type MetaCapiEventName = 'LeadSubmitted' | 'QualifiedLead';

export interface MetaCapiPendingEvent {
	eventName: MetaCapiEventName;
	eventId: string;
	triggerReason: string;
}

export interface MetaCapiEvaluationResult {
	eligible: boolean;
	skipReason?: string;
	adEntryMs: number;
	eventsToSend: MetaCapiPendingEvent[];
}

/**
 * Normaliza teléfonos mexicanos/internacionales al formato `phoneE164` de Zernio
 * (solo dígitos, sin `+`, ej. `6141015179` -> `526141015179`, `+52 1 614...` -> `52614...`).
 */
export function formatPhoneE164Digits(rawPhone?: string | null): string {
	const digits = String(rawPhone || '').replace(/\D/g, '');
	if (!digits) return '';
	if (digits.length === 10) return `52${digits}`;
	if (digits.length === 13 && digits.startsWith('521')) {
		return `52${digits.slice(3)}`;
	}
	return digits;
}

export function buildMetaCapiEventId(
	contactId: string,
	adEntryMs: number,
	eventName: MetaCapiEventName
): string {
	const safeContact = String(contactId || 'unknown')
		.replace(/[^a-zA-Z0-9_-]/g, '')
		.slice(0, 64);
	return `capi_${safeContact}_${adEntryMs}_${eventName}`;
}

/**
 * Evalúa si un turno de Eva v2 (o calificación CRM) debe reportar
 * `LeadSubmitted` y/o `QualifiedLead` a Meta Conversions API vía Zernio.
 */
export function evaluateMetaCapiTriggers(params: {
	contactId: string;
	contact: Partial<Contact> | null | undefined;
	promotedToBadge?: string;
	handoffReason?: string;
	changedFields?: string[];
	nowMs?: number;
	allowTestLead?: boolean;
}): MetaCapiEvaluationResult {
	const nowMs = params.nowMs ?? Date.now();
	const c = params.contact;

	if (!c) {
		return { eligible: false, skipReason: 'missing_contact', adEntryMs: 0, eventsToSend: [] };
	}
	if (c.isTestLead === true && !params.allowTestLead) {
		return { eligible: false, skipReason: 'test_lead_excluded', adEntryMs: 0, eventsToSend: [] };
	}

	const eligibility = evaluateEvaContactEligibility(c);
	if (!eligibility.eligible) {
		return {
			eligible: false,
			skipReason: `ineligible_contact_${eligibility.badge}`,
			adEntryMs: 0,
			eventsToSend: []
		};
	}

	const ctwaClid = String(c.waAdAttribution?.ctwaClid || '').trim();
	const adEntryMs = Number(c.waLastAdEntryMs || c.waAdAttribution?.capturedAtMs || 0);
	if (!ctwaClid && adEntryMs <= 0) {
		return { eligible: false, skipReason: 'no_ctwa_attribution', adEntryMs: 0, eventsToSend: [] };
	}
	if (adEntryMs <= 0 || nowMs - adEntryMs > CAPI_ATTRIBUTION_WINDOW_MS) {
		return {
			eligible: false,
			skipReason: 'attribution_window_expired_7d',
			adEntryMs,
			eventsToSend: []
		};
	}

	const hasConvId = Boolean(String(c.waConversationId || '').trim());
	const phoneDigits = formatPhoneE164Digits(c.telephon || (c as any).phone || c.phoneLast10);
	if (!hasConvId && phoneDigits.length < 10) {
		return { eligible: false, skipReason: 'missing_identifier', adEntryMs, eventsToSend: [] };
	}

	// Si hubo un clic de anuncio más reciente, reiniciar dedup para este nuevo ciclo
	const prevEntryMs = Number(c.metaCapi?.lastAdEntryMs || 0);
	const sameCycle = prevEntryMs === adEntryMs;
	const leadSubmittedSent = sameCycle && Boolean(c.metaCapi?.leadSubmittedAtMs);
	const qualifiedLeadSent = sameCycle && Boolean(c.metaCapi?.qualifiedLeadAtMs);

	const promoted = String(params.promotedToBadge || '').trim().toUpperCase();
	const changedCount = Array.isArray(params.changedFields) ? params.changedFields.length : 0;
	const isCita = params.handoffReason === 'cita';

	const eventsToSend: MetaCapiPendingEvent[] = [];

	const shouldLeadSubmitted =
		!leadSubmittedSent &&
		(promoted === 'E2' || promoted === 'E4' || promoted === 'A2' || changedCount >= 2 || isCita);
	if (shouldLeadSubmitted) {
		eventsToSend.push({
			eventName: 'LeadSubmitted',
			eventId: buildMetaCapiEventId(params.contactId, adEntryMs, 'LeadSubmitted'),
			triggerReason: isCita
				? 'cita_requested'
				: promoted
					? `promoted_${promoted}`
					: 'criteria_captured'
		});
	}

	const shouldQualifiedLead =
		!qualifiedLeadSent && (promoted === 'E4' || promoted === 'A2' || isCita);
	if (shouldQualifiedLead) {
		eventsToSend.push({
			eventName: 'QualifiedLead',
			eventId: buildMetaCapiEventId(params.contactId, adEntryMs, 'QualifiedLead'),
			triggerReason: isCita ? 'cita_requested' : `promoted_${promoted}`
		});
	}

	return {
		eligible: true,
		adEntryMs,
		eventsToSend
	};
}

/**
 * Construye el payload JSON exacto para `POST /api/v1/whatsapp/conversions` de Zernio.
 */
export function buildZernioConversionPayload(params: {
	accountId: string;
	eventName: MetaCapiEventName;
	eventId: string;
	conversationId?: string | null;
	phone?: string | null;
	pageId?: string | null;
	value?: number;
	currency?: string;
}): Record<string, unknown> {
	const payload: Record<string, unknown> = {
		accountId: params.accountId.trim(),
		eventName: params.eventName,
		eventId: params.eventId
	};

	const convId = String(params.conversationId || '').trim();
	if (convId) {
		payload.conversationId = convId;
	}

	const phoneE164 = formatPhoneE164Digits(params.phone);
	if (phoneE164.length >= 10) {
		payload.phoneE164 = phoneE164;
	}

	const pageId = String(params.pageId || '').trim();
	if (pageId) {
		payload.pageId = pageId;
	}

	if (typeof params.value === 'number' && Number.isFinite(params.value) && params.value > 0) {
		payload.value = params.value;
		payload.currency = params.currency || 'MXN';
	}

	return payload;
}
