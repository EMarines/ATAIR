import { timingSafeEqual } from 'node:crypto';
import type { Contact, Property } from '$lib/types';
import { classifyInboundStopIntent } from '$lib/functions/copilotoPlanner';
import { getContactBadgeInfo } from '$lib/functions/contactBadge';
import { isAvailableProperty, isPaymentModeCompatible } from '$lib/functions/propertyMatching';
import { getProposalUrl } from '$lib/functions/urlUtils';
import { PUBLIC_ID_REGEX } from '$lib/server/waInboundCore';

export const EVA_DEBOUNCE_WINDOW_MS = 10_000;
export const EVA_DEBOUNCE_HARD_LIMIT_MS = 20_000;
export const EVA_LOCK_LEASE_MS = 30_000;
export const EVA_MAX_TURNS = 6;
export const EVA_HANDOFF_PAUSE_MS = 24 * 3600_000;

export type EvaAutonomyMode = 'manual' | 'assisted' | 'autonomous';
export type EvaHandoffReason = 'cita' | 'regateo' | 'frustracion_humano' | 'legal_tecnico' | 'max_turns';

export interface EvaRuntimeConfig {
	autonomyMode: EvaAutonomyMode;
	allowTestLeadAssisted?: boolean;
	allowTestLeadAutonomous?: boolean;
}

export function verifyInternalSecret(
	provided: string | null | undefined,
	expected: string | undefined
): boolean {
	const a = String(provided || '').trim();
	const b = String(expected || '').trim();
	if (!a || !b) return false;
	const bufA = Buffer.from(a, 'utf8');
	const bufB = Buffer.from(b, 'utf8');
	if (bufA.length !== bufB.length) return false;
	try {
		return timingSafeEqual(bufA, bufB);
	} catch {
		return false;
	}
}

/**
 * Fail-safe estricto: si falta configuración o es inválida, siempre cae en `'manual'`.
 */
export function resolveAutonomyMode(
	rawConfig: Record<string, unknown> | null | undefined,
	contact?: Partial<Contact> | null
): EvaAutonomyMode {
	const rawMode = String(rawConfig?.autonomyMode || '').trim().toLowerCase();
	let mode: EvaAutonomyMode =
		rawMode === 'autonomous' || rawMode === 'assisted' || rawMode === 'manual'
			? (rawMode as EvaAutonomyMode)
			: 'manual';

	if (contact?.isTestLead === true) {
		if (rawConfig?.allowTestLeadAutonomous === true) return 'autonomous';
		if (rawConfig?.allowTestLeadAssisted === true && mode === 'manual') return 'assisted';
	}

	return mode;
}

export interface DebounceEvalInput {
	triggerEventId?: string;
	firstEventMs: number;
	latestEventMs: number;
	pendingEventIds: string[];
	lockUntilMs?: number;
	nowMs: number;
}

export type DebounceEvalResult =
	| { decision: 'proceed'; hitHardLimit: boolean }
	| { decision: 'skipped_locked'; retryAfterMs: number }
	| { decision: 'skipped_superseded'; reason: string }
	| { decision: 'skipped_empty' };

/**
 * Implementa debounce deslizante de 10s + hard-limit de 20s desde `firstEventMs`,
 * diferenciando `skipped_locked` (reintentar) de `skipped_superseded` (terminar sin reintento).
 */
export function evaluateDebounceWindow(input: DebounceEvalInput): DebounceEvalResult {
	if (input.lockUntilMs && input.lockUntilMs > input.nowMs) {
		return {
			decision: 'skipped_locked',
			retryAfterMs: Math.min(5_000, Math.max(1_500, input.lockUntilMs - input.nowMs))
		};
	}

	if (!Array.isArray(input.pendingEventIds) || input.pendingEventIds.length === 0) {
		return { decision: 'skipped_empty' };
	}

	const elapsedSinceFirst = input.nowMs - input.firstEventMs;
	const elapsedSinceLatest = input.nowMs - input.latestEventMs;
	const hitHardLimit = input.firstEventMs > 0 && elapsedSinceFirst >= EVA_DEBOUNCE_HARD_LIMIT_MS;

	const lastPendingId = input.pendingEventIds[input.pendingEventIds.length - 1];
	if (input.triggerEventId && lastPendingId && input.triggerEventId !== lastPendingId && !hitHardLimit) {
		return {
			decision: 'skipped_superseded',
			reason: 'newer_event_queued'
		};
	}

	if (!hitHardLimit && elapsedSinceLatest < EVA_DEBOUNCE_WINDOW_MS) {
		return {
			decision: 'skipped_superseded',
			reason: 'debounce_window_active'
		};
	}

	return { decision: 'proceed', hitHardLimit };
}

const AUTO_BOT_PATTERNS: RegExp[] = [
	/\bgracias\s+por\s+(?:comunicarte|escribirnos|contactarnos)\s+con\b/i,
	/\ben\s+este\s+momento\s+no\s+(?:podemos|estamos\s+disponibles)\b/i,
	/\bmensaje\s+autom[aá]tico\b/i,
	/\bnuestro\s+horario\s+de\s+atenci[oó]n\b/i,
	/\bselecciona\s+una\s+opci[oó]n\b/i,
	/\bpresiona\s+1\b/i,
	/\brespuesta\s+autom[aá]tica\b/i
];

export function isLikelyAutomatedBotMessage(text: string): boolean {
	const clean = String(text || '').trim();
	if (!clean) return false;
	return AUTO_BOT_PATTERNS.some((re) => re.test(clean));
}

const CITA_RE =
	/\b(?:cita|agendar|agendamos|visita|visitar|visitarla|ver\s+la\s+(?:casa|propiedad|depa|depto|terreno|bodega|local)|verla|conocerla|recorrido|ir\s+a\s+ver|podemos\s+ver|cuando\s+(?:la\s+)?(?:puedo|podemos)\s+ver|ma[nñ]ana\s+a\s+las|hoy\s+a\s+las)\b/i;

const CITA_NEGATION_RE =
	/\b(?:(?:todav[ií]a|a[uú]n|de\s+momento|por\s+ahora|por\s+el\s+momento)?\s*no\s+(?:quiero|necesito|busco|puedo|deseo|ocupo)(?:\s+\w+){0,2}\s+(?:una\s+|la\s+)?(?:cita|visita|verla|recorrido)|no\s+(?:me\s+)?interesa\s+(?:una\s+|la\s+)?(?:cita|visita|verla)|sin\s+(?:cita|visita)|no\s+agend(?:ar|emos)|despu[eé]s\s+(?:agendamos|vemos\s+la\s+cita|te\s+digo\s+para\s+la\s+cita)|luego\s+(?:agendamos|vemos\s+la\s+cita|la\s+vemos)|m[aá]s\s+adelante\s+(?:la\s+vemos|agendamos|visita|cita))\b/i;

const REGATEO_RE =
	/\b(?:cu[aá]nto\s+es\s+lo\s+menos|lo\s+menos|negociable|negociar|descuento|rebaja|bajar(?:le)?\s+el\s+precio|ofrezco|te\s+ofrezco|mi\s+oferta|aceptan\s+oferta|me\s+la\s+dejan\s+en|precio\s+final|tratar\s+el\s+precio)\b/i;

const FRUSTRACION_HUMANO_RE =
	/\b(?:hablar\s+con\s+(?:un\s+)?(?:asesor|humano|persona|agente|due[nñ]o|enrique|claudia)|p[aá]same\s+con|ll[aá]mame|prefiero\s+(?:una\s+)?llamada|eres\s+(?:un\s+)?bot|no\s+me\s+entiendes|ya\s+te\s+dije|p[eé]simo\s+servicio|molest[oa])\b/i;

const LEGAL_TECNICO_RE =
	/\b(?:escritura|escrituras|gravamen|hipoteca\s+vigente|adeudo|predial|uso\s+de\s+suelo|r[eé]gimen\s+de\s+condominio|notar[ií]a|notario|fideicomiso|contrato\s+de\s+promesa|aval[uú]o|dictamen\s+t[eé]cnico|libertad\s+de\s+gravamen|cesi[oó]n\s+de\s+derechos|intestado|juicio|demanda|infonavit\s+segundo\s+cr[eé]dito)\b/i;

export interface HandoffEvaluation {
	triggered: boolean;
	reason?: EvaHandoffReason;
	pushoverPriority: 0 | 2;
	label?: string;
}

/**
 * Evalúa los 4 triggers obligatorios de intervención humana + tope de turnos (`evaTurnCount >= 6`).
 * `cita` siempre escala con Pushover Priority 2 (Emergency).
 */
export function detectHumanHandoffTrigger(
	combinedText: string,
	currentTurnCount: number
): HandoffEvaluation {
	const text = String(combinedText || '').trim();

	if (CITA_RE.test(text) && !CITA_NEGATION_RE.test(text)) {
		return {
			triggered: true,
			reason: 'cita',
			pushoverPriority: 2,
			label: 'SOLICITUD DE CITA (Emergencia)'
		};
	}

	if (FRUSTRACION_HUMANO_RE.test(text)) {
		return {
			triggered: true,
			reason: 'frustracion_humano',
			pushoverPriority: 0,
			label: 'Solicita asesor humano / frustración'
		};
	}

	if (REGATEO_RE.test(text)) {
		return {
			triggered: true,
			reason: 'regateo',
			pushoverPriority: 0,
			label: 'Negociación / regateo de precio'
		};
	}

	if (LEGAL_TECNICO_RE.test(text)) {
		return {
			triggered: true,
			reason: 'legal_tecnico',
			pushoverPriority: 0,
			label: 'Consulta legal o técnica profunda'
		};
	}

	if (currentTurnCount >= EVA_MAX_TURNS) {
		return {
			triggered: true,
			reason: 'max_turns',
			pushoverPriority: 0,
			label: `Tope de ${EVA_MAX_TURNS} turnos de Eva alcanzado`
		};
	}

	return {
		triggered: false,
		pushoverPriority: 0
	};
}

export function extractPublicIdFromText(text: string): string | undefined {
	const match = String(text || '').match(PUBLIC_ID_REGEX);
	return match?.[1] ? match[1].toUpperCase() : undefined;
}

export function buildSearchFormUrl(contactId: string): string {
	return `https://matchhome.vercel.app/buscar?c=${encodeURIComponent(contactId)}`;
}

export interface PropertyGroundingBundle {
	hasProperty: boolean;
	available: boolean;
	publicId?: string;
	ctaUrl: string;
	paymentWarning?: string;
	paymentIncompatibleReason?: string;
	factsText: string;
}

/**
 * Construye el contexto L1 verificable para Eva respetando `show_exact_location`,
 * `isAvailableProperty` e `isPaymentModeCompatible`.
 */
export function buildPropertyGroundingContext(params: {
	property: Partial<Property> | null;
	contact: Partial<Contact>;
	contactId: string;
}): PropertyGroundingBundle {
	const searchUrl = buildSearchFormUrl(params.contactId);
	const prop = params.property;

	if (!prop) {
		return {
			hasProperty: false,
			available: false,
			ctaUrl: searchUrl,
			factsText: `Sin propiedad específica vinculada aún. Enlace para conocer qué busca el cliente: ${searchUrl}`
		};
	}

	const available = isAvailableProperty(prop);
	const publicId = prop.public_id ? String(prop.public_id) : undefined;
	const proposalUrl = publicId
		? getProposalUrl(publicId, { id: params.contactId })
		: searchUrl;

	if (!available) {
		return {
			hasProperty: true,
			available: false,
			publicId,
			ctaUrl: searchUrl,
			factsText: `La propiedad ${publicId || prop.title || ''} YA NO está disponible actualmente. No prometer visita ni disponibilidad. Ofrecer alternativas similares con el enlace de búsqueda: ${searchUrl}`
		};
	}

	const paymentCheck = isPaymentModeCompatible(prop, params.contact);
	const showExact = prop.show_exact_location === true;
	const safeLocation = showExact
		? String(prop.location || prop.colonia || 'Chihuahua')
		: String(
				(Array.isArray(prop.locaProperty) && prop.locaProperty[0]) ||
					prop.colonia ||
					'Chihuahua'
			);

	const priceNum = Number(prop.price || 0);
	const priceLabel =
		priceNum > 0
			? `$${new Intl.NumberFormat('es-MX').format(priceNum)} MXN`
			: 'Consultar precio con asesor';

	const facts: string[] = [
		`Propiedad DISPONIBLE en Match Home Chihuahua:`,
		`- Clave: ${publicId || 'N/D'}`,
		`- Título: ${prop.title || 'Propiedad en Chihuahua'}`,
		`- Operación: ${prop.selecTO || 'Venta'}`,
		`- Precio: ${priceLabel}`,
		`- Zona/Colonia: ${safeLocation}`,
		`- Dirección exacta permitida: ${showExact ? 'SÍ' : 'NO (PROHIBIDO dar calle o número exacto; solo mencionar zona/colonia)'}`,
		`- Recámaras: ${prop.bedrooms ?? 'N/D'} | Baños: ${prop.bathrooms ?? 'N/D'} | Estacionamientos: ${prop.parking_spaces ?? prop.park ?? 'N/D'}`,
		`- Terreno: ${prop.lot_size ?? prop.areaTotal ?? 'N/D'} m² | Construcción: ${prop.construction_size ?? prop.areaBuilding ?? 'N/D'} m²`,
		`- Enlace oficial de ficha y fotos: ${proposalUrl}`
	];

	if (!paymentCheck.compatible && paymentCheck.reason) {
		facts.push(`- ALERTA DE PAGO INCOMPATIBLE: ${paymentCheck.reason}`);
	} else if (paymentCheck.needsConfirmation && paymentCheck.reason) {
		facts.push(`- NOTA DE PAGO: ${paymentCheck.reason}`);
	}

	return {
		hasProperty: true,
		available: true,
		publicId,
		ctaUrl: proposalUrl,
		paymentWarning: paymentCheck.needsConfirmation ? paymentCheck.reason : undefined,
		paymentIncompatibleReason: !paymentCheck.compatible ? paymentCheck.reason : undefined,
		factsText: facts.join('\n')
	};
}

export function buildEvaSystemPrompt(params: {
	contactName: string;
	grounding: PropertyGroundingBundle;
	handoff: HandoffEvaluation;
}): string {
	return [
		'Eres Eva, asistente comercial de Match Home en Chihuahua, México.',
		'Tu tono es cálido, directo, natural y profesional (español de México, sin sonar robótica).',
		'REGLAS INQUEBRANTABLES:',
		'1. Responde máximo en 3 líneas cortas por mensaje.',
		'2. Haz MÁXIMO UNA pregunta natural por turno (nunca lances varias preguntas a la vez).',
		'3. Usa ÚNICAMENTE los datos verificados de la ficha abajo. Nunca inventes precios, medidas, créditos ni direcciones.',
		'4. Si "Dirección exacta permitida" es NO, nunca inventes ni des calle o número; comparte solo la zona/colonia y el enlace oficial.',
		'5. Cuando pidan más información, fotos, ubicación o detalles, incluye el enlace oficial proporcionado abajo.',
		params.handoff.triggered
			? `6. HANDOFF ACTIVO (${params.handoff.label}): confirma brevemente con amabilidad que ya avisaste de inmediato a Enrique o Claudia para atender personalmente este punto (${params.handoff.reason}), sin comprometer precios ni horarios exactos.`
			: '6. Si el cliente pregunta si sigue disponible, confírmalo según la ficha y comparte el enlace oficial con una sola pregunta de avance.',
		'',
		`Nombre del lead: ${params.contactName || 'Cliente'}`,
		'--- DATOS VERIFICADOS L1 ---',
		params.grounding.factsText
	].join('\n');
}

export function buildFallbackEvaReply(params: {
	contactName: string;
	grounding: PropertyGroundingBundle;
	handoff: HandoffEvaluation;
}): string {
	const firstName = String(params.contactName || '').trim().split(/\s+/)[0];
	const greeting = firstName && firstName.toLowerCase() !== 'lead' ? `Hola ${firstName}` : 'Hola';

	if (params.handoff.triggered) {
		if (params.handoff.reason === 'cita') {
			return `${greeting}, con gusto coordinamos tu visita. Ya le avisé de inmediato a Enrique y Claudia para confirmar horario contigo hoy mismo.`;
		}
		return `${greeting}, gracias por escribirnos. Ya le pasé tu mensaje directamente a Enrique y Claudia para que te atiendan personalmente enseguida.`;
	}

	if (params.grounding.hasProperty && params.grounding.available) {
		return `${greeting}, sí sigue disponible. Aquí puedes ver fotos y ficha completa: ${params.grounding.ctaUrl} ¿Te gustaría saber algo más o prefieres agendar una visita?`;
	}

	if (params.grounding.hasProperty && !params.grounding.available) {
		return `${greeting}, esa propiedad ya no se encuentra disponible, pero tenemos opciones similares. Si nos compartes qué buscas aquí te mando las mejores hoy mismo: ${params.grounding.ctaUrl}`;
	}

	return `${greeting}, gracias por contactar a Match Home Chihuahua. Para mandarte justo las opciones que encajen contigo, puedes dejarnos tu búsqueda aquí: ${params.grounding.ctaUrl}`;
}

export interface PreFlightCheckResult {
	canSend: boolean;
	reason?: string;
}

/**
 * Doble control justo antes de enviar por Zernio:
 * valida que ningún humano haya tomado el control durante la latencia del LLM
 * y que exista ventana de 24h o 72h gratuita abierta.
 */
export function evaluatePreFlightBeforeSend(params: {
	contact: Partial<Contact> | null | undefined;
	nowMs: number;
}): PreFlightCheckResult {
	const c = params.contact || {};
	const pausedUntil = Number(c.evaPausedUntilMs || 0);
	if (pausedUntil > params.nowMs) {
		return { canSend: false, reason: 'aborted_human_took_over' };
	}

	const serviceUntil = Number(c.waServiceWindowUntilMs || 0);
	const freeEntryUntil = Number(c.waFreeEntryWindowUntilMs || 0);
	const hasAnyWindowConfigured = serviceUntil > 0 || freeEntryUntil > 0;
	if (hasAnyWindowConfigured && serviceUntil <= params.nowMs && freeEntryUntil <= params.nowMs) {
		return { canSend: false, reason: 'window_expired' };
	}

	return { canSend: true };
}

export function buildStructuredHandoffSummary(params: {
	contactName: string;
	phone: string;
	reason: string;
	combinedText: string;
	publicId?: string;
	contactId: string;
}): string {
	return [
		`Lead: ${params.contactName || 'Sin nombre'} (${params.phone || 'Sin tel'})`,
		`Motivo: ${params.reason}`,
		params.publicId ? `Propiedad: ${params.publicId}` : 'Propiedad: Sin vincular',
		`Mensaje: "${String(params.combinedText || '').slice(0, 220)}"`,
		`Ficha ATAIR: https://atair.vercel.app/contact/${params.contactId}`
	].join('\n');
}

export function evaluateStopOrPauseIntent(combinedText: string) {
	return classifyInboundStopIntent(combinedText);
}

const EVA_ALLOWED_BADGES = new Set(['E1', 'E2', 'E3', 'E4', 'A1', 'A2']);

/**
 * Compuerta de elegibilidad de Eva v2:
 * Solo atiende compradores/arrendatarios activos (`E1–E4`, `A1`, `A2`).
 * Bloquea automáticamente `E5`, `E6`, `OW`, agentes (`S1`/`S2`/`S3`/`MH`), `NA`, `INV`, `PAU` e `IN`.
 */
export function evaluateEvaContactEligibility(
	contact: Partial<Contact> | null | undefined
): { eligible: boolean; badge: string; reason?: string } {
	if (!contact) {
		return { eligible: false, badge: 'NONE', reason: 'missing_contact' };
	}
	if (contact.isActive === false) {
		const badge = getContactBadgeInfo(contact as Contact);
		return { eligible: false, badge: badge.text, reason: 'inactive_contact' };
	}
	const badge = getContactBadgeInfo(contact as Contact);
	if (badge.isAgent) {
		return { eligible: false, badge: badge.text, reason: 'agent_or_colleague' };
	}
	if (badge.isOwner) {
		return { eligible: false, badge: badge.text, reason: 'owner_role' };
	}
	if (badge.isOther) {
		return { eligible: false, badge: badge.text, reason: 'other_role' };
	}
	if (badge.isInvestor) {
		return { eligible: false, badge: badge.text, reason: 'investor_role' };
	}
	if (!EVA_ALLOWED_BADGES.has(badge.text)) {
		return { eligible: false, badge: badge.text, reason: `stage_excluded_${badge.text}` };
	}
	return { eligible: true, badge: badge.text };
}

/**
 * Horario de silencio Pushover Priority 2 en Chihuahua (`America/Chihuahua`):
 * - 08:00 a 20:59 hora local: Priority 2 (rompe modo silencio para citas).
 * - 21:00 a 07:59 hora local: baja a Priority 0 (aviso silencioso).
 */
export function resolvePushoverPriorityForChihuahua(
	basePriority: 0 | 2,
	nowMs = Date.now()
): {
	priority: 0 | 2;
	quietHoursDowngraded: boolean;
	isQuietHours: boolean;
	chihuahuaHour: number;
} {
	const hourPart = new Intl.DateTimeFormat('en-US', {
		timeZone: 'America/Chihuahua',
		hour: 'numeric',
		hour12: false
	}).format(new Date(nowMs));
	let chihuahuaHour = parseInt(hourPart, 10);
	if (!Number.isFinite(chihuahuaHour) || chihuahuaHour === 24) {
		chihuahuaHour = 0;
	}
	const isQuietHours = chihuahuaHour < 8 || chihuahuaHour >= 21;
	if (basePriority === 2 && isQuietHours) {
		return {
			priority: 0,
			quietHoursDowngraded: true,
			isQuietHours: true,
			chihuahuaHour
		};
	}
	return {
		priority: basePriority,
		quietHoursDowngraded: false,
		isQuietHours,
		chihuahuaHour
	};
}
