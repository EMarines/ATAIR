import type { Contact, CopilotoTodoMeta, Property } from '$lib/types';
import { formatPropertyTypePhrase } from '$lib/functions/copilotoPlanner';
import { getProposalUrl } from '$lib/functions/urlUtils';
import { capitalize } from '$lib/functions/capitalize';
import { formatZona } from '$lib/functions/tagConverters';

export const CIA_DEFAULT_DAILY_LIMIT = 15;
export const WA_FREE_TEXT_WINDOW_MS = 24 * 60 * 60 * 1000;
const CHIHUAHUA_TZ = 'America/Chihuahua';

export type CiaTemplateName =
	| 'nuevo_inventario_match'
	| 'seguimiento_busqueda_matchhome'
	| 'reactivacion_permiso_matchhome'
	| 'actualizar_busqueda_matchhome';

export interface CiaTemplateComponent {
	type: 'BODY' | 'body';
	text: string;
	example: {
		body_text: string[][];
	};
}

export interface CiaTemplateSpec {
	name: CiaTemplateName;
	category: 'MARKETING';
	language: 'es_MX';
	description: string;
	components: CiaTemplateComponent[];
}

export const CIA_WHATSAPP_TEMPLATES: CiaTemplateSpec[] = [
	{
		name: 'nuevo_inventario_match',
		category: 'MARKETING',
		language: 'es_MX',
		description: 'Envío de propiedad compatible en E1/E2/E4 fuera de ventana 24h.',
		components: [
			{
				type: 'BODY',
				text: 'Hola {{1}}, te comparto una propiedad en {{2}} con precio de {{3}} que coincide con lo que buscas. Puedes ver fotos y detalles aquí: {{4}}. ¿Te gustaría que coordinemos una visita o te envío otra opción?',
				example: {
					body_text: [
						[
							'Carlos',
							'San Francisco',
							'$3,250,000',
							'https://matchhome.vercel.app/propuesta/EB-SS1832'
						]
					]
				}
			}
		]
	},
	{
		name: 'seguimiento_busqueda_matchhome',
		category: 'MARKETING',
		language: 'es_MX',
		description: 'Seguimiento, recalibración E4 o WhatsApp tras llamada sin respuesta.',
		components: [
			{
				type: 'BODY',
				text: 'Hola {{1}}, te saludamos de Match Home para dar seguimiento a tu búsqueda de {{2}} en Chihuahua y saber cómo prefieres que te apoyemos. ¿Sigues buscando o prefieres que lo retomemos más adelante?',
				example: {
					body_text: [['Carlos', 'una casa']]
				}
			}
		]
	},
	{
		name: 'reactivacion_permiso_matchhome',
		category: 'MARKETING',
		language: 'es_MX',
		description: 'Paso 1 E3 frío o chequeo trimestral PAU (sin enlaces).',
		components: [
			{
				type: 'BODY',
				text: 'Hola {{1}}, hace tiempo nos contactaste buscando propiedad en {{2}}. Solo paso a confirmar con respeto si sigues buscando inmueble o ya resolviste tu compra. Si gustas, responde este mensaje y te ayudamos sin compromiso.',
				example: {
					body_text: [['Carlos', 'Zona Reliz']]
				}
			}
		]
	},
	{
		name: 'actualizar_busqueda_matchhome',
		category: 'MARKETING',
		language: 'es_MX',
		description: 'Paso 2 E3 con enlace al formulario rápido /buscar.',
		components: [
			{
				type: 'BODY',
				text: 'Hola {{1}}, te comparto este enlace rápido para que en 30 segundos nos indiques exactamente qué propiedad buscas y enviarte solo opciones a tu medida: {{2}}. Quedo atento a lo que necesites.',
				example: {
					body_text: [['Carlos', 'https://matchhome.vercel.app/buscar?c=demo123']]
				}
			}
		]
	}
];

export function getChihuahuaDateKey(nowMs: number = Date.now()): string {
	return new Intl.DateTimeFormat('en-CA', {
		timeZone: CHIHUAHUA_TZ,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit'
	}).format(new Date(nowMs));
}

export function isWhatsAppWindowOpen(
	params: {
		waWindowExpiresAtMs?: number | null;
		waLastInboundMs?: number | null;
		lastInboundMs?: number | null;
	},
	nowMs: number = Date.now()
): { open: boolean; expiresAtMs: number | null } {
	const explicitExpires = Number(params?.waWindowExpiresAtMs || 0);
	if (Number.isFinite(explicitExpires) && explicitExpires > nowMs) {
		return { open: true, expiresAtMs: explicitExpires };
	}

	const lastIn = Math.max(
		Number(params?.waLastInboundMs || 0) || 0,
		Number(params?.lastInboundMs || 0) || 0
	);
	if (lastIn > 0 && nowMs - lastIn < WA_FREE_TEXT_WINDOW_MS) {
		return { open: true, expiresAtMs: lastIn + WA_FREE_TEXT_WINDOW_MS };
	}

	return {
		open: false,
		expiresAtMs: Number.isFinite(explicitExpires) && explicitExpires > 0 ? explicitExpires : null
	};
}

export function sanitizeTemplateParam(value: unknown, fallback: string): string {
	const cleaned = String(value ?? '')
		.replace(/[\r\n\t]+/g, ' ')
		.replace(/\s{2,}/g, ' ')
		.trim();
	return cleaned || fallback;
}

export function resolveCiaTemplateName(
	meta: Partial<CopilotoTodoMeta>,
	options?: { afterMissedCall?: boolean }
): CiaTemplateName {
	if (options?.afterMissedCall) {
		return 'seguimiento_busqueda_matchhome';
	}

	if (meta.stage === 'PAU' || meta.isPausedCheckIn || meta.coldStep === 'step1_check') {
		return 'reactivacion_permiso_matchhome';
	}

	if (meta.coldStep === 'step2_send_link' || (meta.stage === 'E3' && Boolean(meta.e3FormUrl))) {
		return 'actualizar_busqueda_matchhome';
	}

	if (
		!meta.isE4SaturationCheckIn &&
		Array.isArray(meta.propertyIds) &&
		meta.propertyIds.length > 0 &&
		(meta.stage === 'E4' ||
			meta.stage === 'E1' ||
			(meta.stage === 'E2' && meta.e2Step === 'send_options'))
	) {
		return 'nuevo_inventario_match';
	}

	return 'seguimiento_busqueda_matchhome';
}

function resolvePropertyLocationForTemplate(property: any, contact?: Partial<Contact>): string {
	let raw = '';
	if (property) {
		if (typeof property.colonia === 'string' && property.colonia.trim()) {
			raw = property.colonia;
		} else if (typeof property.location === 'string' && property.location.trim()) {
			raw = property.location;
		} else if (property.location && typeof property.location.name === 'string') {
			raw = property.location.name;
		} else if (typeof property.ubicacion === 'string' && property.ubicacion.trim()) {
			raw = property.ubicacion;
		}
	}

	const cleaned = raw
		.replace(/,?\s*Chihuahua,?\s*Chihuahua/gi, '')
		.replace(/,?\s*Chihuahua/gi, '')
		.replace(/^colonia\s+/i, '')
		.replace(/^col\.?\s+/i, '')
		.trim();

	if (cleaned) {
		return sanitizeTemplateParam(cleaned, 'Chihuahua');
	}

	if (property) {
		const zona = formatZona(property);
		if (zona) {
			return sanitizeTemplateParam(`Zona ${zona}`, 'Chihuahua');
		}
	}

	if (Array.isArray(contact?.locaProperty) && contact.locaProperty.length > 0) {
		return sanitizeTemplateParam(capitalize(String(contact.locaProperty[0])), 'Chihuahua');
	}

	return 'Chihuahua';
}

function resolveFirstName(contact?: Partial<Contact> | null, meta?: Partial<CopilotoTodoMeta>): string {
	const raw = String(contact?.name || meta?.fullName || '').trim().split(/\s+/)[0] || '';
	return sanitizeTemplateParam(raw ? capitalize(raw) : '', 'Cliente');
}

function renderTemplatePreview(name: CiaTemplateName, params: string[]): string {
	const spec = CIA_WHATSAPP_TEMPLATES.find((t) => t.name === name);
	let text = spec?.components[0]?.text || '';
	params.forEach((value, idx) => {
		text = text.replace(`{{${idx + 1}}}`, value);
	});
	return text;
}

export interface CiaWhatsAppDispatchFreeText {
	deliveryType: 'free_text';
	text: string;
	windowOpen: true;
	windowExpiresAtMs: number | null;
	previewText: string;
	templateName: null;
	languageCode: null;
	components: null;
}

export interface CiaWhatsAppDispatchTemplate {
	deliveryType: 'template';
	templateName: CiaTemplateName;
	languageCode: 'es_MX';
	components: Array<{
		type: 'body';
		parameters: Array<{ type: 'text'; text: string }>;
	}>;
	previewText: string;
	windowOpen: false;
	windowExpiresAtMs: number | null;
	text: null;
}

export type CiaWhatsAppDispatch = CiaWhatsAppDispatchFreeText | CiaWhatsAppDispatchTemplate;

export function resolveCiaWhatsAppDispatch(params: {
	contact: Partial<Contact> & { id?: string; waWindowExpiresAtMs?: number | null; waLastInboundMs?: number | null; lastInboundMs?: number | null };
	meta: Partial<CopilotoTodoMeta>;
	draftText?: string | null;
	property?: Partial<Property> | any | null;
	nowMs?: number;
	baseUrl?: string;
	afterMissedCall?: boolean;
}): CiaWhatsAppDispatch {
	const nowMs = params.nowMs ?? Date.now();
	const baseUrl = (params.baseUrl || 'https://matchhome.vercel.app').replace(/\/+$/, '');
	const contactId = String(params.contact?.id || params.meta?.contactId || '').trim();
	const windowState = isWhatsAppWindowOpen(
		{
			waWindowExpiresAtMs:
				params.contact?.waWindowExpiresAtMs ?? params.meta?.waWindowExpiresAtMs ?? null,
			waLastInboundMs: params.contact?.waLastInboundMs ?? null,
			lastInboundMs: params.contact?.lastInboundMs ?? params.meta?.lastInboundMs ?? null
		},
		nowMs
	);

	const cleanDraft = String(params.draftText ?? params.meta?.whatsappDraft ?? '').trim();
	if (windowState.open && cleanDraft) {
		return {
			deliveryType: 'free_text',
			text: cleanDraft,
			previewText: cleanDraft,
			windowOpen: true,
			windowExpiresAtMs: windowState.expiresAtMs,
			templateName: null,
			languageCode: null,
			components: null
		};
	}

	const templateName = resolveCiaTemplateName(params.meta, {
		afterMissedCall: params.afterMissedCall
	});
	const firstName = resolveFirstName(params.contact, params.meta);

	let paramValues: string[] = [];

	if (templateName === 'nuevo_inventario_match') {
		const locationText = resolvePropertyLocationForTemplate(params.property, params.contact);
		const priceNum = Number(params.property?.price || 0);
		const formattedPrice =
			priceNum > 0
				? `$${new Intl.NumberFormat('es-MX').format(priceNum)}`
				: 'precio de oportunidad';
		const fallbackLink = params.property?.public_id
			? getProposalUrl(params.property.public_id, contactId || params.contact?.name)
			: `${baseUrl}/buscar${contactId ? `?c=${encodeURIComponent(contactId)}` : ''}`;
		const metaLink =
			Array.isArray(params.meta?.propertyLinks) && params.meta.propertyLinks[0]
				? String(params.meta.propertyLinks[0]).trim()
				: '';
		const propertyLink = sanitizeTemplateParam(metaLink || fallbackLink, baseUrl);
		paramValues = [
			firstName,
			locationText,
			sanitizeTemplateParam(formattedPrice, 'precio de oportunidad'),
			propertyLink
		];
	} else if (templateName === 'seguimiento_busqueda_matchhome') {
		const propPhrase = formatPropertyTypePhrase(
			params.contact?.selecTP,
			params.contact?.propCont
		);
		paramValues = [firstName, sanitizeTemplateParam(propPhrase, 'una propiedad')];
	} else if (templateName === 'reactivacion_permiso_matchhome') {
		const zone =
			Array.isArray(params.contact?.locaProperty) && params.contact.locaProperty.length > 0
				? sanitizeTemplateParam(capitalize(String(params.contact.locaProperty[0])), 'Chihuahua')
				: resolvePropertyLocationForTemplate(params.property, params.contact);
		paramValues = [firstName, zone];
	} else {
		const rawUrl =
			String(params.meta?.e3FormUrl || '').trim() ||
			`${baseUrl}/buscar${contactId ? `?c=${encodeURIComponent(contactId)}` : ''}`;
		paramValues = [firstName, sanitizeTemplateParam(rawUrl, `${baseUrl}/buscar`)];
	}

	return {
		deliveryType: 'template',
		templateName,
		languageCode: 'es_MX',
		components: [
			{
				type: 'body',
				parameters: paramValues.map((text) => ({ type: 'text', text }))
			}
		],
		previewText: renderTemplatePreview(templateName, paramValues),
		windowOpen: false,
		windowExpiresAtMs: windowState.expiresAtMs,
		text: null
	};
}

export function evaluateCiaDailyCap(
	sentToday: number,
	dailyLimit: number = CIA_DEFAULT_DAILY_LIMIT
): {
	allowed: boolean;
	sentCount: number;
	dailyLimit: number;
	remaining: number;
	error?: string;
} {
	const safeLimit =
		Number.isFinite(dailyLimit) && dailyLimit > 0 ? Math.floor(dailyLimit) : CIA_DEFAULT_DAILY_LIMIT;
	const safeSent = Number.isFinite(sentToday) && sentToday > 0 ? Math.floor(sentToday) : 0;
	const remaining = Math.max(0, safeLimit - safeSent);

	if (safeSent >= safeLimit) {
		return {
			allowed: false,
			sentCount: safeSent,
			dailyLimit: safeLimit,
			remaining: 0,
			error: `Límite diario anti-ban alcanzado (${safeSent}/${safeLimit} envíos CIA hoy). Continúa mañana o sube el tope en system_config/eva_runtime.`
		};
	}

	return {
		allowed: true,
		sentCount: safeSent,
		dailyLimit: safeLimit,
		remaining
	};
}

export function formatZernioCiaError(rawError: string): string {
	const raw = String(rawError || '').trim();
	const low = raw.toLowerCase();

	if (
		low.includes('131042') ||
		low.includes('payment') ||
		low.includes('billing') ||
		low.includes('funding')
	) {
		return 'Meta requiere dar de alta el método de pago en MatchHome (#680) para entregar plantillas fuera de 24h. No se envió ningún mensaje.';
	}

	if (
		low.includes('132001') ||
		(low.includes('template') &&
			(low.includes('not exist') ||
				low.includes('not found') ||
				low.includes('not approved') ||
				low.includes('pending')))
	) {
		return 'La plantilla oficial aún no está aprobada en la cuenta 614 540 4003. Créala o revisa su estado en /herramientas.';
	}

	if (low.includes('131047') || low.includes('re-engagement') || low.includes('24 hour')) {
		return 'La ventana de 24h venció; se requiere plantilla aprobada para contactar a este lead.';
	}

	return raw ? `Error enviando vía Zernio: ${raw}` : 'Error desconocido enviando vía Zernio.';
}
