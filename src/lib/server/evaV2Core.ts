import type { Contact, Property, WaAttachment } from '$lib/types';
import { CANONICAL_STAGE_LABELS, getContactBadgeInfo } from '$lib/functions/contactBadge';
import {
	extractPropertyIdentifiers,
	extractPropertyPrice,
	findPropertiesInPriceRangeForContact,
	formatPaymentModeLabel,
	getPropertyInventoryPriority,
	isAvailableProperty,
	isPaymentModeCompatible,
	matchPropertiesForContact,
	normalizeAmenityToken,
	normalizeMatchText,
	normalizePaymentMode,
	normalizePropertyType,
	resolveContactOperation,
	resolvePropertyOperation
} from '$lib/functions/propertyMatching';
import { formatZona, tagToUbicacion } from '$lib/functions/tagConverters';
import { getProposalUrl } from '$lib/functions/urlUtils';
import {
	EVA_MAX_TURNS,
	buildSearchFormUrl,
	detectHumanHandoffTrigger,
	resolvePushoverPriorityForChihuahua,
	type HandoffEvaluation,
	type PropertyGroundingBundle
} from '$lib/server/evaRespondCore';

export type EvaIntent =
	| 'general_inquiry'
	| 'property_inquiry'
	| 'search_options'
	| 'provide_criteria'
	| 'appointment_request'
	| 'price_negotiation'
	| 'legal_technical'
	| 'human_request_or_frustration'
	| 'stop'
	| 'pause';

export type EvaUrgency = 'inmediata' | '1_3_meses' | '3_6_meses' | 'explorando';

export interface EvaExtractedProfile {
	operation?: 'sale' | 'rental' | null;
	propertyType?: string | null;
	zones?: string[];
	coloniaQuery?: string | null;
	budget?: number | null;
	bedrooms?: number | null;
	bathrooms?: number | null;
	parking?: number | null;
	paymentMode?: string | null;
	preApproved?: boolean | null;
	urgency?: EvaUrgency | null;
	hasPropertyToSell?: boolean | null;
	amenities?: string[];
}

export interface EvaTurnAnalysis {
	intent: EvaIntent;
	audioTranscript?: string | null;
	mentionedPublicId?: string | null;
	needsInventorySearch: boolean;
	appointmentConfidence: 'none' | 'tentative' | 'explicit';
	extractedProfile: EvaExtractedProfile;
}

export interface EvaHistoryMessage {
	id?: string;
	direction: 'inbound' | 'outbound';
	channel?: string;
	actorType?: 'human' | 'agent' | 'system';
	actorId?: string;
	text?: string;
	transcript?: string;
	timestampMs: number;
	attachments?: WaAttachment[];
}

export interface EvaInventorySearchResult {
	recommended: Property[];
	recommendedPublicIds: string[];
	hiddenSynergyIds: string[];
	strategy: 'exact_match' | 'price_range_fallback' | 'colonia_fallback' | 'none';
}

export type EvaNextQuestionKey =
	| 'payment_mode'
	| 'budget'
	| 'zone'
	| 'property_type'
	| 'urgency'
	| 'has_property_to_sell'
	| 'schedule_visit';

export interface EvaProfileMergeResult {
	mergedContact: Partial<Contact>;
	contactPatch: Record<string, unknown>;
	changedFields: string[];
	previousBadge: string;
	promotedToStage?: string;
	promotedToBadge?: string;
	missingNextQuestionKey: EvaNextQuestionKey;
}

export interface EvaResolvedHandoff extends HandoffEvaluation {
	basePriority: 0 | 2;
	quietHoursDowngraded: boolean;
	isQuietHours: boolean;
	chihuahuaHour: number;
}

export interface EvaReplySafetyCheck {
	valid: boolean;
	reason?: string;
	unauthorizedUrls?: string[];
}

const SUPPORTED_AUDIO_MIMES = new Set([
	'audio/ogg',
	'audio/mpeg',
	'audio/mp3',
	'audio/mp4',
	'audio/aac',
	'audio/wav',
	'audio/webm',
	'audio/flac',
	'audio/amr'
]);

const ALLOWED_PROPERTY_TYPE_LABELS: Record<string, string> = {
	casa: 'Casa',
	departamento: 'Departamento',
	terreno: 'Terreno',
	'local comercial': 'Local comercial',
	bodega: 'Bodega',
	oficina: 'Oficina'
};

const VALID_URGENCY = new Set<EvaUrgency>(['inmediata', '1_3_meses', '3_6_meses', 'explorando']);

/**
 * Normaliza MIME de notas de voz de WhatsApp para Gemini multimodal.
 */
export function normalizeAudioMimeType(rawMime?: string): string | null {
	const base = String(rawMime || '')
		.split(';')[0]
		.trim()
		.toLowerCase();
	if (!base) return null;
	if (base === 'application/ogg' || base === 'audio/opus') return 'audio/ogg';
	if (base === 'audio/x-m4a' || base === 'audio/m4a') return 'audio/mp4';
	if (base === 'audio/x-wav') return 'audio/wav';
	return SUPPORTED_AUDIO_MIMES.has(base) ? base : null;
}

/**
 * Formatea los últimos mensajes reales de `wa_events` para dar memoria multi-turno a Eva.
 */
export function formatConversationHistoryForPrompt(
	events: EvaHistoryMessage[],
	maxMessages = 10
): string {
	if (!Array.isArray(events) || events.length === 0) {
		return 'Sin historial previo registrado.';
	}

	const ordered = [...events]
		.filter((ev) => ev && typeof ev.timestampMs === 'number')
		.sort((a, b) => a.timestampMs - b.timestampMs)
		.slice(-Math.max(1, maxMessages));

	const lines: string[] = [];
	for (const ev of ordered) {
		const isHumanAdvisor =
			ev.direction === 'outbound' &&
			(ev.actorType === 'human' ||
				ev.channel === 'whatsapp_echo' ||
				ev.channel === 'whatsapp_manual');
		const speaker =
			ev.direction === 'inbound' ? '[Lead]' : isHumanAdvisor ? '[Asesor humano]' : '[Eva]';

		const cleanText = String(ev.text || '').trim();
		const cleanTranscript = String(ev.transcript || '').trim();
		const hasAudio =
			Array.isArray(ev.attachments) &&
			ev.attachments.some(
				(a) => a?.mediaType === 'audio' || normalizeAudioMimeType(a?.mimeType) !== null
			);

		if (cleanTranscript && cleanText) {
			lines.push(`${speaker} ${cleanText} | [Nota de voz]: ${cleanTranscript}`);
		} else if (cleanTranscript) {
			lines.push(`${speaker} [Nota de voz]: ${cleanTranscript}`);
		} else if (cleanText) {
			lines.push(`${speaker} ${cleanText}`);
		} else if (hasAudio) {
			lines.push(`${speaker} [Nota de voz sin transcripción]`);
		}
	}

	return lines.length > 0 ? lines.join('\n') : 'Sin historial previo registrado.';
}

/**
 * Regla comercial estricta aprobada por Enrique:
 * Eva v2 solo recomienda inventario propio/autorizado disponible: MH (1), EB (2) y S1 (3).
 * S2 y S3 nunca se recomiendan de forma autónoma.
 */
export function isEvaRecommendableProperty(prop: Partial<Property> | null | undefined): boolean {
	if (!prop) return false;
	return isAvailableProperty(prop) && getPropertyInventoryPriority(prop) <= 3;
}

function propertyMatchesColoniaQuery(prop: Partial<Property>, normQuery: string): boolean {
	if (!normQuery) return false;
	const haystack = normalizeMatchText(
		[
			prop.colonia,
			typeof prop.location === 'string' ? prop.location : prop.location?.name,
			prop.title,
			prop.description
		]
			.filter(Boolean)
			.join(' ')
	);
	return haystack.includes(normQuery);
}

function resolveSafePropertyZoneLabel(prop: Partial<Property>): string {
	if (prop.show_exact_location === true) {
		return String(
			prop.colonia ||
				(typeof prop.location === 'string' ? prop.location : prop.location?.name) ||
				formatZona(prop) ||
				'Chihuahua'
		).trim();
	}
	return String(
		prop.colonia ||
			(Array.isArray(prop.locaProperty) && prop.locaProperty[0]) ||
			formatZona(prop) ||
			'Chihuahua'
	).trim();
}

function collectPublicIds(props: Property[]): string[] {
	return props
		.map((p) => String(p.public_id || p.id || '').trim().toUpperCase())
		.filter(Boolean);
}

/**
 * Extractor determinístico de respaldo (defensa en profundidad si Gemini falla).
 * Extrae operación, tipo, zonas canónicas, presupuesto MXN, recámaras y forma de pago.
 */
export function extractFallbackProfileFromText(text: string): EvaExtractedProfile {
	const raw = String(text || '').trim();
	if (!raw) return {};
	const norm = normalizeMatchText(raw);
	const profile: EvaExtractedProfile = {};

	// Operación
	if (/\b(?:renta|rentar|alquilar|arrendamiento|en\s+renta)\b/i.test(norm)) {
		profile.operation = 'rental';
	} else if (/\b(?:venta|comprar|compra|en\s+venta)\b/i.test(norm)) {
		profile.operation = 'sale';
	}

	// Tipo de propiedad
	if (/\b(?:depa|depto|departamento)s?\b/i.test(norm)) {
		profile.propertyType = 'Departamento';
	} else if (/\bterrenos?\b|\blotes?\b/i.test(norm)) {
		profile.propertyType = 'Terreno';
	} else if (/\blocal(?:es)?(?:\s+comercial(?:es)?)?\b/i.test(norm)) {
		profile.propertyType = 'Local comercial';
	} else if (/\bbodegas?\b/i.test(norm)) {
		profile.propertyType = 'Bodega';
	} else if (/\bcasas?\b/i.test(norm)) {
		profile.propertyType = 'Casa';
	}

	// Zonas canónicas Chihuahua (priorizando compuestas antes que simples)
	const zonePatterns: Array<[string, RegExp]> = [
		['centronorte', /\bcentro\s*[-]?\s*norte\b/i],
		['centrosur', /\bcentro\s*[-]?\s*sur\b/i],
		['noreste', /\bnoreste\b|\bnor\s*este\b/i],
		['noroeste', /\bnoroeste\b|\bnor\s*oeste\b/i],
		['sureste', /\bsureste\b|\bsur\s*este\b/i],
		['suroeste', /\bsuroeste\b|\bsur\s*oeste\b/i],
		['norte', /\b(?:zona\s+)?norte\b/i],
		['sur', /\b(?:zona\s+)?sur\b/i],
		['oeste', /\b(?:zona\s+)?oeste\b|\bponiente\b/i],
		['este', /\b(?:zona\s+)?este\b|\boriente\b/i]
	];
	let maskedForZones = norm;
	const foundZones: string[] = [];
	for (const [canonical, re] of zonePatterns) {
		if (re.test(maskedForZones)) {
			foundZones.push(canonical);
			maskedForZones = maskedForZones.replace(re, ' ');
		}
	}
	if (foundZones.length > 0) {
		profile.zones = foundZones;
	}

	// Presupuesto MXN
	const millionHalfMatch = norm.match(/\b(\d+(?:[.,]\d+)?)\s*millon(?:es)?\s+y\s+medio\b/i);
	const millionMatch = norm.match(/\b(\d+(?:[.,]\d+)?)\s*(?:millon(?:es)?|m\b|mdp\b|mxn\s*m\b)/i);
	const thousandMatch = norm.match(/\b(\d+(?:[.,]\d+)?)\s*mil\b/i);
	const numericMoneyMatch = raw.match(/\$\s*(\d{1,3}(?:[,\s]\d{3})+|\d{5,9})/);
	const plainBigNumberMatch = norm.match(/\b(\d{1,3}(?:,\d{3}){2,}|\d{6,8})\b/);

	if (millionHalfMatch) {
		const base = Number(millionHalfMatch[1].replace(',', '.'));
		if (Number.isFinite(base)) profile.budget = Math.round((base + 0.5) * 1_000_000);
	} else if (millionMatch) {
		const base = Number(millionMatch[1].replace(',', '.'));
		if (Number.isFinite(base) && base >= 0.2 && base <= 500) {
			profile.budget = Math.round(base * 1_000_000);
		}
	} else if (numericMoneyMatch) {
		const amt = Number(numericMoneyMatch[1].replace(/[,\s]/g, ''));
		if (Number.isFinite(amt) && amt >= 2_000) profile.budget = Math.round(amt);
	} else if (thousandMatch) {
		const base = Number(thousandMatch[1].replace(',', '.'));
		if (Number.isFinite(base) && base >= 2 && base <= 500_000) {
			profile.budget = Math.round(base * 1_000);
		}
	} else if (plainBigNumberMatch) {
		const amt = Number(plainBigNumberMatch[1].replace(/,/g, ''));
		if (Number.isFinite(amt) && amt >= 200_000 && amt <= 500_000_000) {
			profile.budget = Math.round(amt);
		}
	}

	// Recámaras
	const bedsMatch = norm.match(/\b(\d{1,2})\s*(?:recamaras?|rec\.?|habitaciones?|cuartos?)\b/i);
	if (bedsMatch) {
		const beds = Number(bedsMatch[1]);
		if (Number.isFinite(beds) && beds >= 1 && beds <= 12) profile.bedrooms = beds;
	}

	// Forma de pago
	if (/\bcofinavit\b/i.test(norm)) {
		profile.paymentMode = formatPaymentModeLabel('cofinavit');
	} else if (/\binfonavit\b/i.test(norm)) {
		profile.paymentMode = formatPaymentModeLabel('infonavit');
	} else if (/\bfovissste\b/i.test(norm)) {
		profile.paymentMode = formatPaymentModeLabel('fovissste');
	} else if (/\b(?:credito\s+hipotecario|credito\s+bancario|hipotecario|bancario|banco)\b/i.test(norm)) {
		profile.paymentMode = formatPaymentModeLabel('credito hipotecario');
	} else if (/\b(?:contado|recurso(?:s)?\s+propio(?:s)?|efectivo)\b/i.test(norm)) {
		profile.paymentMode = formatPaymentModeLabel('contado');
	}

	if (/\bpre\s*[-]?\s*aprobado\b/i.test(norm)) {
		profile.preApproved = true;
	}

	return profile;
}

/**
 * Buscador determinista en vivo para Eva v2:
 * - Solo recomienda MH → EB → S1 (prioridad <= 3).
 * - Si el lead especificó zona(s) en el turno actual (`preferredZones`), busca primero solo
 *   en esas zonas para evitar que zonas viejas del contacto diluyan la petición actual.
 * - Si no hay matches en MH/EB/S1 pero sí en S2/S3, devuelve hasta 3 `hiddenSynergyIds`
 *   para auditoría/Pushover interno sin mostrarlos al lead.
 */
export function rankAndSelectEvaInventory(params: {
	contact: Partial<Contact>;
	catalog: Property[];
	excludePublicIds?: string[];
	preferredZones?: string[];
	coloniaQuery?: string | null;
	maxResults?: number;
}): EvaInventorySearchResult {
	const maxResults =
		typeof params.maxResults === 'number' && params.maxResults > 0 ? params.maxResults : 2;
	const normColonia = normalizeMatchText(params.coloniaQuery || params.contact.evaProfile?.coloniaQuery || '');
	const excludedUpper = new Set(
		(params.excludePublicIds || []).map((id) => String(id || '').trim().toUpperCase()).filter(Boolean)
	);

	const filterExcluded = (list: Property[]) =>
		list.filter((p) => {
			if (!p) return false;
			if (excludedUpper.size === 0) return true;
			return !extractPropertyIdentifiers(p).some((id) => excludedUpper.has(id.toUpperCase()));
		});

	const allowedPool = filterExcluded(params.catalog.filter((p) => isEvaRecommendableProperty(p)));
	const synergyHoldbackPool = filterExcluded(
		params.catalog.filter((p) => isAvailableProperty(p) && getPropertyInventoryPriority(p) >= 4)
	);

	// Construir zonas prioritarias del turno actual (si existen)
	const turnZones = Array.from(
		new Set(
			(params.preferredZones || [])
				.map((z) => tagToUbicacion(z))
				.filter((z): z is string => Boolean(z))
				.map((z) => formatZona(z))
		)
	);

	const runMatchPass = (searchContact: Partial<Contact>) => {
		let matched = matchPropertiesForContact(searchContact as Contact, allowedPool, {
			excludeAlreadySent: true,
			prioritizeInventory: true,
			maxResults: 10
		});
		let passStrategy: EvaInventorySearchResult['strategy'] =
			matched.length > 0 ? 'exact_match' : 'none';

		if (matched.length > 0 && normColonia) {
			matched = [...matched].sort((a, b) => {
				const aCol = propertyMatchesColoniaQuery(a, normColonia) ? 1 : 0;
				const bCol = propertyMatchesColoniaQuery(b, normColonia) ? 1 : 0;
				if (aCol !== bCol) return bCol - aCol;
				return getPropertyInventoryPriority(a) - getPropertyInventoryPriority(b);
			});
		}
		matched = matched.slice(0, maxResults);

		if (matched.length === 0) {
			matched = findPropertiesInPriceRangeForContact(searchContact, allowedPool, {
				tolerance: 0.25,
				excludeAlreadySent: true,
				maxResults
			});
			if (matched.length > 0) {
				passStrategy = 'price_range_fallback';
			}
		}

		return { matched, passStrategy };
	};

	// 1. Si hay zonas explícitas en este turno, buscar primero acotado a ellas
	let recommended: Property[] = [];
	let strategy: EvaInventorySearchResult['strategy'] = 'none';

	if (turnZones.length > 0) {
		const scopedPass = runMatchPass({ ...params.contact, locaProperty: turnZones });
		recommended = scopedPass.matched;
		strategy = scopedPass.passStrategy;
	}

	// 2. Si no hubo resultados acotados (o no hubo zonas explícitas en este turno), ampliar a todas las zonas del contacto
	if (recommended.length === 0) {
		const fullPass = runMatchPass(params.contact);
		recommended = fullPass.matched;
		strategy = fullPass.passStrategy;
	}

	// 3. Fallback por colonia solicitada + operación + tipo + compatibilidad de pago
	if (recommended.length === 0 && normColonia) {
		const contactOp = resolveContactOperation(params.contact);
		const contactType = normalizePropertyType(params.contact.selecTP || params.contact.typeProperty);
		const sentSet = new Set(
			(Array.isArray(params.contact.sendedProperties) ? params.contact.sendedProperties : [])
				.map((s) => String(s || '').trim().toUpperCase())
				.filter(Boolean)
		);

		recommended = allowedPool
			.filter((p) => {
				if (!propertyMatchesColoniaQuery(p, normColonia)) return false;
				if (sentSet.size > 0 && extractPropertyIdentifiers(p).some((id) => sentSet.has(id.toUpperCase()))) {
					return false;
				}
				const propOp = resolvePropertyOperation(p);
				if (contactOp && propOp && propOp !== contactOp) return false;
				if (contactType) {
					const propType = normalizePropertyType(p.property_type || p.selecTP);
					if (propType && propType !== contactType) return false;
				}
				if (!isPaymentModeCompatible(p, params.contact).compatible) return false;
				return true;
			})
			.sort((a, b) => getPropertyInventoryPriority(a) - getPropertyInventoryPriority(b))
			.slice(0, maxResults);

		if (recommended.length > 0) {
			strategy = 'colonia_fallback';
		}
	}

	// 4. Solo si no hay nada en MH/EB/S1, revisar S2/S3 únicamente para alerta interna
	let hiddenSynergyIds: string[] = [];
	if (recommended.length === 0 && synergyHoldbackPool.length > 0) {
		let hiddenMatches = matchPropertiesForContact(params.contact as Contact, synergyHoldbackPool, {
			excludeAlreadySent: true,
			prioritizeInventory: true,
			maxResults: 3
		});
		if (hiddenMatches.length === 0) {
			hiddenMatches = findPropertiesInPriceRangeForContact(params.contact, synergyHoldbackPool, {
				tolerance: 0.25,
				excludeAlreadySent: true,
				maxResults: 3
			});
		}
		hiddenSynergyIds = collectPublicIds(hiddenMatches).slice(0, 3);
	}

	return {
		recommended,
		recommendedPublicIds: collectPublicIds(recommended),
		hiddenSynergyIds,
		strategy
	};
}

function isReasonableBudget(amount: number, operation: 'sale' | 'rental' | null): boolean {
	if (!Number.isFinite(amount) || amount <= 0) return false;
	if (operation === 'rental') return amount >= 2_000 && amount <= 500_000;
	return amount >= 200_000 && amount <= 500_000_000;
}

function normalizePropertyTypeLabel(raw: string | null | undefined): string | null {
	const norm = normalizePropertyType(raw);
	if (!norm) return null;
	if (ALLOWED_PROPERTY_TYPE_LABELS[norm]) return ALLOWED_PROPERTY_TYPE_LABELS[norm];
	const clean = normalizeMatchText(raw);
	if (clean.includes('bodega')) return 'Bodega';
	if (clean.includes('oficina')) return 'Oficina';
	return null;
}

function computeNextQuestionKey(contact: Partial<Contact>): EvaNextQuestionKey {
	const op = resolveContactOperation(contact);
	const propType = normalizePropertyType(contact.selecTP || contact.typeProperty);
	const hasBudget = Number(contact.budget || 0) > 0 || Boolean(String(contact.rangeProp || '').trim());
	const hasZone =
		(Array.isArray(contact.locaProperty) && contact.locaProperty.length > 0) ||
		Boolean(contact.evaProfile?.coloniaQuery);
	const hasPayment = Boolean(String(contact.modePay || '').trim());
	const hasUrgency = Boolean(contact.evaProfile?.urgency);
	const askedSell =
		contact.evaProfile?.hasPropertyToSell === true ||
		contact.evaProfile?.hasPropertyToSell === false;

	if (op !== 'rental' && !hasPayment) return 'payment_mode';
	if (!hasBudget) return 'budget';
	if (!hasZone) return 'zone';
	if (!propType) return 'property_type';
	if (!hasUrgency) return 'urgency';
	if (!askedSell && op !== 'rental') return 'has_property_to_sell';
	return 'schedule_visit';
}

/**
 * Fusiona los criterios extraídos por Eva v2 sin tocar jamás `notes` ni `comContact`,
 * y promueve etapa de forma monotónica (`E1 → E2 → E4`, `A1 → A2`).
 */
export function mergeExtractedProfileIntoContact(
	contact: Partial<Contact>,
	extracted: EvaExtractedProfile | null | undefined,
	intent: EvaIntent | undefined,
	nowMs: number
): EvaProfileMergeResult {
	const ext = extracted || {};
	const mergedContact: Partial<Contact> = {
		...contact,
		locaProperty: Array.isArray(contact.locaProperty) ? [...contact.locaProperty] : [],
		tagsProperty: Array.isArray(contact.tagsProperty) ? [...contact.tagsProperty] : [],
		evaProfile: contact.evaProfile ? { ...contact.evaProfile } : {}
	};
	const contactPatch: Record<string, unknown> = {};
	const changedFields: string[] = [];

	const currentBadgeInfo = getContactBadgeInfo(contact as Contact);
	const previousBadge = currentBadgeInfo.text;

	// Operación
	const existingOp = resolveContactOperation(mergedContact);
	const nextOp = ext.operation === 'sale' || ext.operation === 'rental' ? ext.operation : null;
	if (nextOp && nextOp !== existingOp) {
		const opLabel = nextOp === 'rental' ? 'Renta' : 'Venta';
		mergedContact.selecTO = opLabel;
		mergedContact.typeOperation = opLabel;
		contactPatch.selecTO = opLabel;
		contactPatch.typeOperation = opLabel;
		changedFields.push('selecTO');
	}
	const effectiveOp = resolveContactOperation(mergedContact);

	// Tipo de propiedad
	const nextPropTypeLabel = normalizePropertyTypeLabel(ext.propertyType);
	if (nextPropTypeLabel) {
		const prevNorm = normalizePropertyType(mergedContact.selecTP || mergedContact.typeProperty);
		const nextNorm = normalizePropertyType(nextPropTypeLabel);
		if (nextNorm !== prevNorm) {
			mergedContact.selecTP = nextPropTypeLabel;
			mergedContact.typeProperty = nextPropTypeLabel;
			contactPatch.selecTP = nextPropTypeLabel;
			contactPatch.typeProperty = nextPropTypeLabel;
			changedFields.push('selecTP');
		}
	}

	// Zonas canónicas
	if (Array.isArray(ext.zones) && ext.zones.length > 0) {
		const existingZones = new Set(
			(mergedContact.locaProperty || []).map((z) => tagToUbicacion(z) || normalizeMatchText(z)).filter(Boolean)
		);
		const updatedZones = [...(mergedContact.locaProperty || [])];
		let addedZone = false;
		for (const rawZone of ext.zones) {
			const canonical = tagToUbicacion(rawZone);
			if (canonical && !existingZones.has(canonical)) {
				existingZones.add(canonical);
				updatedZones.push(formatZona(canonical));
				addedZone = true;
			}
		}
		if (addedZone) {
			mergedContact.locaProperty = updatedZones;
			contactPatch.locaProperty = updatedZones;
			changedFields.push('locaProperty');
		}
	}

	// Presupuesto
	if (typeof ext.budget === 'number' && isReasonableBudget(ext.budget, effectiveOp)) {
		const rounded = Math.round(ext.budget);
		if (Number(mergedContact.budget || 0) !== rounded) {
			mergedContact.budget = rounded;
			contactPatch.budget = rounded;
			changedFields.push('budget');
		}
	}

	// Recámaras / Baños / Estacionamientos
	if (typeof ext.bedrooms === 'number' && ext.bedrooms >= 1 && ext.bedrooms <= 12) {
		const val = Math.round(ext.bedrooms);
		if (Number(mergedContact.numBeds || 0) !== val) {
			mergedContact.numBeds = val;
			contactPatch.numBeds = val;
			changedFields.push('numBeds');
		}
	}
	if (typeof ext.bathrooms === 'number' && ext.bathrooms >= 1 && ext.bathrooms <= 12) {
		const val = Math.round(ext.bathrooms);
		if (Number(mergedContact.numBaths || 0) !== val) {
			mergedContact.numBaths = val;
			contactPatch.numBaths = val;
			changedFields.push('numBaths');
		}
	}
	if (typeof ext.parking === 'number' && ext.parking >= 1 && ext.parking <= 10) {
		const val = Math.round(ext.parking);
		if (Number(mergedContact.numParks || 0) !== val) {
			mergedContact.numParks = val;
			contactPatch.numParks = val;
			changedFields.push('numParks');
		}
	}

	// Forma de pago
	if (ext.paymentMode && String(ext.paymentMode).trim()) {
		const normPay = normalizePaymentMode(ext.paymentMode);
		if (normPay) {
			const label = formatPaymentModeLabel(normPay);
			if (normalizePaymentMode(mergedContact.modePay) !== normPay) {
				mergedContact.modePay = label;
				contactPatch.modePay = label;
				changedFields.push('modePay');
			}
		}
	}

	// Amenidades
	if (Array.isArray(ext.amenities) && ext.amenities.length > 0) {
		const existingAmenities = new Set(
			(mergedContact.tagsProperty || []).map((t) => normalizeAmenityToken(t)).filter(Boolean)
		);
		const updatedAmenities = [...(mergedContact.tagsProperty || [])];
		let addedAmenity = false;
		for (const rawAmenity of ext.amenities) {
			const norm = normalizeAmenityToken(rawAmenity);
			if (norm && !existingAmenities.has(norm)) {
				existingAmenities.add(norm);
				updatedAmenities.push(String(rawAmenity).trim());
				addedAmenity = true;
			}
		}
		if (addedAmenity) {
			mergedContact.tagsProperty = updatedAmenities;
			contactPatch.tagsProperty = updatedAmenities;
			changedFields.push('tagsProperty');
		}
	}

	// Campos enriquecidos México (`evaProfile`)
	const nextEvaProfile = { ...(mergedContact.evaProfile || {}) };
	let evaProfileChanged = false;

	if (ext.urgency && VALID_URGENCY.has(ext.urgency) && nextEvaProfile.urgency !== ext.urgency) {
		nextEvaProfile.urgency = ext.urgency;
		evaProfileChanged = true;
		changedFields.push('evaProfile.urgency');
	}
	if (typeof ext.preApproved === 'boolean' && nextEvaProfile.preApproved !== ext.preApproved) {
		nextEvaProfile.preApproved = ext.preApproved;
		evaProfileChanged = true;
		changedFields.push('evaProfile.preApproved');
	}
	if (
		typeof ext.hasPropertyToSell === 'boolean' &&
		nextEvaProfile.hasPropertyToSell !== ext.hasPropertyToSell
	) {
		nextEvaProfile.hasPropertyToSell = ext.hasPropertyToSell;
		evaProfileChanged = true;
		changedFields.push('evaProfile.hasPropertyToSell');
	}
	if (ext.coloniaQuery && String(ext.coloniaQuery).trim()) {
		const cleanCol = String(ext.coloniaQuery).trim().slice(0, 80);
		if (nextEvaProfile.coloniaQuery !== cleanCol) {
			nextEvaProfile.coloniaQuery = cleanCol;
			evaProfileChanged = true;
			changedFields.push('evaProfile.coloniaQuery');
		}
	}

	if (evaProfileChanged || intent) {
		if (evaProfileChanged) {
			nextEvaProfile.lastQualifiedAtMs = nowMs;
		}
		if (intent) {
			nextEvaProfile.lastIntent = intent;
		}
		mergedContact.evaProfile = nextEvaProfile;
		contactPatch.evaProfile = nextEvaProfile;
	}

	// Promoción monotónica de etapa (nunca degrada ni toca E5/E6/OW/agentes)
	const hasOp = Boolean(effectiveOp);
	const hasPropType = Boolean(normalizePropertyType(mergedContact.selecTP || mergedContact.typeProperty));
	const hasBudget =
		Number(mergedContact.budget || 0) > 0 || Boolean(String(mergedContact.rangeProp || '').trim());
	const hasZone =
		(Array.isArray(mergedContact.locaProperty) && mergedContact.locaProperty.length > 0) ||
		Boolean(mergedContact.evaProfile?.coloniaQuery);
	const hasPayment = Boolean(String(mergedContact.modePay || '').trim());

	const coreCount = [hasOp, hasPropType, hasBudget, hasZone, hasPayment].filter(Boolean).length;

	let promotedToStage: string | undefined;
	let promotedToBadge: string | undefined;

	const isBuyerFullProfile =
		hasOp && hasPropType && hasBudget && hasZone && (effectiveOp === 'rental' || hasPayment);
	const isTenantFullProfile = hasPropType && hasBudget && hasZone;

	if ((previousBadge === 'E1' || previousBadge === 'E2' || previousBadge === 'E3') && isBuyerFullProfile) {
		promotedToStage = CANONICAL_STAGE_LABELS[4];
		promotedToBadge = 'E4';
	} else if (previousBadge === 'E1' && coreCount >= 2) {
		promotedToStage = CANONICAL_STAGE_LABELS[2];
		promotedToBadge = 'E2';
	} else if (previousBadge === 'A1' && isTenantFullProfile) {
		promotedToStage = 'A2';
		promotedToBadge = 'A2';
	}

	if (promotedToStage) {
		mergedContact.contactStage = promotedToStage;
		contactPatch.contactStage = promotedToStage;
		changedFields.push('contactStage');
	}

	return {
		mergedContact,
		contactPatch,
		changedFields,
		previousBadge,
		promotedToStage,
		promotedToBadge,
		missingNextQuestionKey: computeNextQuestionKey(mergedContact)
	};
}

/**
 * Resuelve handoff combinando análisis semántico LLM + respaldo determinístico
 * + regla de horario de silencio Pushover Priority 2 (`America/Chihuahua`).
 */
export function resolveHandoffFromAnalysis(params: {
	analysis: EvaTurnAnalysis | null;
	combinedText: string;
	currentTurnCount: number;
	nowMs: number;
}): EvaResolvedHandoff {
	let base: HandoffEvaluation;

	if (params.analysis) {
		if (
			params.analysis.intent === 'appointment_request' &&
			params.analysis.appointmentConfidence !== 'none'
		) {
			base = {
				triggered: true,
				reason: 'cita',
				pushoverPriority: 2,
				label: 'SOLICITUD DE CITA (Emergencia)'
			};
		} else if (params.analysis.intent === 'human_request_or_frustration') {
			base = {
				triggered: true,
				reason: 'frustracion_humano',
				pushoverPriority: 0,
				label: 'Solicita asesor humano / frustración'
			};
		} else if (params.analysis.intent === 'price_negotiation') {
			base = {
				triggered: true,
				reason: 'regateo',
				pushoverPriority: 0,
				label: 'Negociación / regateo de precio'
			};
		} else if (params.analysis.intent === 'legal_technical') {
			base = {
				triggered: true,
				reason: 'legal_tecnico',
				pushoverPriority: 0,
				label: 'Consulta legal o técnica profunda'
			};
		} else if (params.currentTurnCount >= EVA_MAX_TURNS) {
			base = {
				triggered: true,
				reason: 'max_turns',
				pushoverPriority: 0,
				label: `Tope de ${EVA_MAX_TURNS} turnos de Eva alcanzado`
			};
		} else {
			base = { triggered: false, pushoverPriority: 0 };
		}
	} else {
		base = detectHumanHandoffTrigger(params.combinedText, params.currentTurnCount);
	}

	const quiet = resolvePushoverPriorityForChihuahua(base.pushoverPriority, params.nowMs);
	return {
		...base,
		basePriority: base.pushoverPriority,
		pushoverPriority: quiet.priority,
		quietHoursDowngraded: quiet.quietHoursDowngraded,
		isQuietHours: quiet.isQuietHours,
		chihuahuaHour: quiet.chihuahuaHour
	};
}

function formatRecommendedPropertiesBlock(properties: Property[], contactId: string): string {
	if (properties.length === 0) return 'Sin recomendaciones adicionales en este turno.';
	return properties
		.map((p, idx) => {
			const publicId = String(p.public_id || p.id || '').trim();
			const priceNum = extractPropertyPrice(p);
			const priceLabel =
				priceNum > 0
					? `$${new Intl.NumberFormat('es-MX').format(priceNum)} MXN`
					: 'Consultar precio';
			const zone = resolveSafePropertyZoneLabel(p);
			const url = publicId ? getProposalUrl(publicId, { id: contactId }) : buildSearchFormUrl(contactId);
			return [
				`Opción ${idx + 1}: ${publicId} — ${p.title || 'Propiedad en Chihuahua'}`,
				`  Precio: ${priceLabel} | Zona/Colonia: ${zone} | Dirección exacta permitida: ${p.show_exact_location === true ? 'SÍ' : 'NO'}`,
				`  Recámaras: ${p.bedrooms ?? 'N/D'} | Baños: ${p.bathrooms ?? 'N/D'} | Estac.: ${p.parking_spaces ?? 'N/D'} | Terreno: ${p.lot_size ?? 'N/D'} m² | Const.: ${p.construction_size ?? 'N/D'} m²`,
				`  Enlace oficial: ${url}`
			].join('\n');
		})
		.join('\n');
}

const NEXT_QUESTION_LABELS: Record<EvaNextQuestionKey, string> = {
	payment_mode: 'Confirmar forma de pago (contado, crédito bancario, Infonavit, Fovissste o Cofinavit)',
	budget: 'Conocer su presupuesto aproximado',
	zone: 'Confirmar en qué zona o colonias de Chihuahua busca',
	property_type: 'Confirmar qué tipo de propiedad busca (casa, depa, terreno, local)',
	urgency: 'Saber en qué plazo planea mudarse o invertir',
	has_property_to_sell: 'Preguntar amablemente si también tiene una propiedad que quiera vender',
	schedule_visit: 'Proponer avanzar a visita o llamada breve con Enrique/Claudia (con doble alternativa)'
};

export function buildEvaV2AnalyzerPrompt(params: {
	historyText: string;
	currentText: string;
	hasAudio: boolean;
	existingContact: Partial<Contact>;
	groundedPublicId?: string;
}): string {
	const summaryProfile = {
		operation: params.existingContact.selecTO || params.existingContact.typeOperation || null,
		propertyType: params.existingContact.selecTP || params.existingContact.typeProperty || null,
		budget: params.existingContact.budget || null,
		zones: params.existingContact.locaProperty || [],
		coloniaQuery: params.existingContact.evaProfile?.coloniaQuery || null,
		modePay: params.existingContact.modePay || null,
		bedrooms: params.existingContact.numBeds || null,
		urgency: params.existingContact.evaProfile?.urgency || null,
		hasPropertyToSell: params.existingContact.evaProfile?.hasPropertyToSell ?? null
	};

	return [
		'Eres el analizador estructurado de Eva v2 (Match Home Chihuahua, México).',
		'Devuelve EXCLUSIVAMENTE un objeto JSON válido con este esquema exacto:',
		JSON.stringify({
			intent:
				'general_inquiry | property_inquiry | search_options | provide_criteria | appointment_request | price_negotiation | legal_technical | human_request_or_frustration | stop | pause',
			audioTranscript: 'string o null',
			mentionedPublicId: 'clave MH-... o EB-... o null',
			needsInventorySearch: true,
			appointmentConfidence: 'none | tentative | explicit',
			extractedProfile: {
				operation: 'sale | rental | null',
				propertyType: 'Casa | Departamento | Terreno | Local comercial | Bodega | null',
				zones: ['norte', 'centronorte', 'centrosur', 'sur', 'oeste', 'este', 'noreste', 'noroeste', 'sureste', 'suroeste'],
				coloniaQuery: 'string o null',
				budget: 'number en MXN (ej. 3500000) o null',
				bedrooms: 'number o null',
				bathrooms: 'number o null',
				parking: 'number o null',
				paymentMode: 'contado | credito hipotecario | infonavit | fovissste | cofinavit | null',
				preApproved: 'boolean o null',
				urgency: 'inmediata | 1_3_meses | 3_6_meses | explorando | null',
				hasPropertyToSell: 'boolean o null',
				amenities: ['string']
			}
		}),
		'REGLAS CRÍTICAS:',
		'1. Si hay nota de voz adjunta, transcribe con fidelidad lo que dice el lead en `audioTranscript` (español MX). Si no hay audio, usa null.',
		'2. "Todavía no quiero cita", "aún no quiero verla", "sin visita" NO son `appointment_request` (`appointmentConfidence: "none"`).',
		'3. Solo marca `appointment_request` cuando el lead realmente pide ver/visitar/agendar una propiedad o llamada con fecha/horario.',
		'4. Interpreta precios mexicanos: "3.5M" o "3 millones y medio" -> 3500000; "18 mil de renta" -> 18000 con operation "rental".',
		'5. No inventes datos que no haya dicho el lead en el turno actual (ni repitas suposiciones).',
		'6. `needsInventorySearch = true` si pide otras opciones, alternativas, qué tenemos disponible, o da criterios de búsqueda sin propiedad puntual.',
		'7. Usa `stop` si pide que no le escriban más o ya compró; `pause` si dice "por ahora no" / "más adelante".',
		'',
		`Perfil actual guardado: ${JSON.stringify(summaryProfile)}`,
		`Propiedad de contexto actual: ${params.groundedPublicId || 'ninguna'}`,
		'--- HISTORIAL RECIENTE ---',
		params.historyText,
		'--- MENSAJE ACTUAL ---',
		params.currentText || (params.hasAudio ? '[El lead envió únicamente nota de voz adjunta]' : '[Sin texto]')
	].join('\n');
}

export function buildEvaV2ReplyPrompt(params: {
	contactName: string;
	contactId: string;
	historyText: string;
	currentText: string;
	grounding: PropertyGroundingBundle;
	recommendedProperties: Property[];
	hiddenSynergyCount: number;
	handoff: EvaResolvedHandoff;
	missingNextQuestionKey: EvaNextQuestionKey;
	mergedContact: Partial<Contact>;
}): string {
	const recBlock = formatRecommendedPropertiesBlock(params.recommendedProperties, params.contactId);
	const searchUrl = buildSearchFormUrl(params.contactId);

	const handoffRule = params.handoff.triggered
		? params.handoff.reason === 'cita' && params.handoff.isQuietHours
			? '6. HANDOFF DE CITA EN HORARIO NOCTURNO (21:00–07:59 Chihuahua): confirma con calidez que recibiste su solicitud de visita y que mañana a primera hora Enrique o Claudia le confirman horario. No prometas una hora exacta hoy.'
			: `6. HANDOFF ACTIVO (${params.handoff.label}): confirma brevemente que ya avisaste de inmediato a Enrique o Claudia para atender personalmente este punto (${params.handoff.reason}), sin comprometer precios ni horarios exactos.`
		: `6. Enfoque del siguiente paso (máximo UNA pregunta natural): ${NEXT_QUESTION_LABELS[params.missingNextQuestionKey]}.`;

	const synergyNote =
		params.recommendedProperties.length === 0 && params.hiddenSynergyCount > 0
			? '- Nota interna: hay posibles opciones de colegas por confirmar, pero NO las menciones como confirmadas ni inventes fichas; di que Enrique o Claudia le confirman opciones adicionales y comparte el enlace de búsqueda.'
			: '';

	return [
		'Eres Eva, asistente comercial de Match Home en Chihuahua, México.',
		'Estilo: cálida, ágil, natural y directa (español MX, estilo neuroventas sin sonar robótica ni a folleto frío).',
		'REGLAS INQUEBRANTABLES:',
		'1. Sé breve: máximo 3 a 4 líneas cortas (si muestras 1 o 2 opciones, usa viñetas compactas de 1 línea por opción).',
		'2. Haz MÁXIMO UNA pregunta natural por turno al final. Nunca lances cuestionarios ni varias preguntas juntas.',
		'3. Usa ÚNICAMENTE los datos y enlaces oficiales listados abajo. JAMÁS inventes precios, m², créditos, disponibilidad ni URLs.',
		'4. Si "Dirección exacta permitida" es NO, PROHIBIDO dar calle o número exacto; menciona solo zona/colonia y el enlace oficial.',
		'5. No repitas preguntas de datos que el perfil ya tiene.',
		handoffRule,
		synergyNote,
		'',
		`Nombre del lead: ${params.contactName || 'Cliente'}`,
		`Perfil conocido: op=${params.mergedContact.selecTO || 'N/D'}, tipo=${params.mergedContact.selecTP || 'N/D'}, pres=${params.mergedContact.budget || 'N/D'}, zona=${(params.mergedContact.locaProperty || []).join(', ') || params.mergedContact.evaProfile?.coloniaQuery || 'N/D'}, pago=${params.mergedContact.modePay || 'N/D'}, urgencia=${params.mergedContact.evaProfile?.urgency || 'N/D'}`,
		'--- PROPIEDAD CONSULTADA (L1) ---',
		params.grounding.factsText,
		'--- OPCIONES VIVAS RECOMENDADAS (SOLO MH/EB/S1) ---',
		recBlock,
		`Enlace de búsqueda personalizada: ${searchUrl}`,
		'--- HISTORIAL RECIENTE ---',
		params.historyText,
		'--- MENSAJE ACTUAL DEL LEAD ---',
		params.currentText || '[Sin texto]'
	]
		.filter(Boolean)
		.join('\n');
}

/**
 * Guardia anti-alucinación para salida final de Eva v2:
 * bloquea respuestas vacías, demasiado largas o con URLs no autorizadas.
 */
export function validateEvaReplySafety(params: {
	reply: string;
	allowedUrls: string[];
}): EvaReplySafetyCheck {
	const clean = String(params.reply || '').trim();
	if (!clean) {
		return { valid: false, reason: 'empty_reply' };
	}
	if (clean.length > 950) {
		return { valid: false, reason: 'reply_too_long' };
	}

	const allowedSet = new Set(params.allowedUrls.map((u) => String(u || '').trim()).filter(Boolean));
	const urlMatches = clean.match(/https?:\/\/[^\s"'<>]+/gi) || [];
	const unauthorizedUrls: string[] = [];

	for (const rawUrl of urlMatches) {
		const trimmed = rawUrl.replace(/[.,;:!?)\]]+$/g, '');
		if (!allowedSet.has(trimmed)) {
			unauthorizedUrls.push(trimmed);
		}
	}

	if (unauthorizedUrls.length > 0) {
		return {
			valid: false,
			reason: 'unauthorized_url',
			unauthorizedUrls
		};
	}

	return { valid: true };
}

export function buildEvaV2FallbackReply(params: {
	contactName: string;
	contactId: string;
	grounding: PropertyGroundingBundle;
	recommendedProperties: Property[];
	handoff: EvaResolvedHandoff;
}): string {
	const firstName = String(params.contactName || '').trim().split(/\s+/)[0];
	const greeting = firstName && firstName.toLowerCase() !== 'lead' ? `Hola ${firstName}` : 'Hola';
	const searchUrl = buildSearchFormUrl(params.contactId);

	if (params.handoff.triggered) {
		if (params.handoff.reason === 'cita') {
			return params.handoff.isQuietHours
				? `${greeting}, con gusto coordinamos tu visita. Ya dejé tu solicitud lista para que mañana a primera hora Enrique o Claudia te confirmen horario.`
				: `${greeting}, con gusto coordinamos tu visita. Ya le avisé de inmediato a Enrique y Claudia para confirmar horario contigo hoy mismo.`;
		}
		return `${greeting}, gracias por escribirnos. Ya le pasé tu mensaje directamente a Enrique y Claudia para que te atiendan personalmente enseguida.`;
	}

	if (params.recommendedProperties.length > 0) {
		const lines = params.recommendedProperties.slice(0, 2).map((p) => {
			const pid = String(p.public_id || p.id || '').trim();
			const priceNum = extractPropertyPrice(p);
			const priceTxt =
				priceNum > 0 ? `$${new Intl.NumberFormat('es-MX').format(priceNum)}` : 'Consultar';
			const zone = resolveSafePropertyZoneLabel(p);
			const url = pid ? getProposalUrl(pid, { id: params.contactId }) : searchUrl;
			return `• ${zone} · ${priceTxt}: ${url}`;
		});
		const intro =
			params.grounding.hasProperty && !params.grounding.available
				? `${greeting}, esa opción ya no está disponible, pero te dejo estas alternativas activas:`
				: `${greeting}, tengo estas opciones disponibles que encajan con lo que buscas:`;
		return `${intro}\n${lines.join('\n')}\n¿Cuál te llama más la atención para revisarla?`;
	}

	if (params.grounding.hasProperty && params.grounding.available) {
		return `${greeting}, sí sigue disponible. Aquí puedes ver fotos y ficha completa: ${params.grounding.ctaUrl} ¿Te gustaría revisarla con tu forma de pago o prefieres ver otra opción?`;
	}

	if (params.grounding.hasProperty && !params.grounding.available) {
		return `${greeting}, esa propiedad ya no se encuentra disponible, pero tenemos opciones similares. Compártenos qué buscas aquí para mandarte las mejores: ${searchUrl}`;
	}

	return `${greeting}, gracias por contactar a Match Home Chihuahua. Para mandarte opciones exactas a tu búsqueda, compártenos tus criterios aquí: ${searchUrl}`;
}

export function buildEvaV2HandoffSummary(params: {
	contactName: string;
	phone: string;
	contactId: string;
	reason: string;
	combinedText: string;
	audioTranscript?: string | null;
	previousBadge: string;
	promotedToBadge?: string;
	mergedContact: Partial<Contact>;
	publicId?: string;
	recommendedPublicIds: string[];
	hiddenSynergyIds: string[];
	quietHoursDowngraded?: boolean;
}): string {
	const stageTxt = params.promotedToBadge
		? `${params.previousBadge} → ${params.promotedToBadge}`
		: params.previousBadge;
	const profileBits: string[] = [];
	const budgetNum = Number(params.mergedContact.budget || 0);
	if (budgetNum > 0) {
		profileBits.push(`$${new Intl.NumberFormat('es-MX').format(budgetNum)}`);
	}
	if (params.mergedContact.modePay) {
		profileBits.push(String(params.mergedContact.modePay));
	}
	if (params.mergedContact.evaProfile?.preApproved === true) {
		profileBits.push('Preaprobado');
	}
	const zoneTxt =
		(Array.isArray(params.mergedContact.locaProperty) && params.mergedContact.locaProperty.join(', ')) ||
		params.mergedContact.evaProfile?.coloniaQuery ||
		'';
	if (zoneTxt) profileBits.push(zoneTxt);
	if (params.mergedContact.evaProfile?.urgency) {
		profileBits.push(`Plazo: ${params.mergedContact.evaProfile.urgency}`);
	}
	if (params.mergedContact.evaProfile?.hasPropertyToSell === true) {
		profileBits.push('🔥 También vende propiedad (OW)');
	}

	const lines = [
		`Lead: ${params.contactName || 'Sin nombre'} (${params.phone || 'Sin tel'}) · ${stageTxt}`,
		`Motivo: ${params.reason}${params.quietHoursDowngraded ? ' [Silenciado por horario 21–08h]' : ''}`,
		params.publicId ? `Propiedad: ${params.publicId}` : 'Propiedad: Sin vincular',
		profileBits.length > 0 ? `Perfil: ${profileBits.join(' | ')}` : '',
		params.recommendedPublicIds.length > 0
			? `Sugeridas (MH/EB/S1): ${params.recommendedPublicIds.join(', ')}`
			: '',
		params.hiddenSynergyIds.length > 0
			? `🔒 Opciones S2/S3 (confirmar con colega): ${params.hiddenSynergyIds.join(', ')}`
			: '',
		params.audioTranscript ? `Audio: "${params.audioTranscript.slice(0, 180)}"` : '',
		`Msg: "${String(params.combinedText || '').slice(0, 180)}"`,
		`Ficha ATAIR: https://atair.vercel.app/contact/${params.contactId}`
	];

	return lines.filter(Boolean).join('\n');
}

/**
 * Clave ISO de semana (`YYYY-Www`) para telemetría semanal en `system_config/eva_telemetry_{weekKey}`.
 */
export function getIsoWeekKey(nowMs = Date.now()): string {
	const d = new Date(nowMs);
	const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
	const dayNum = utc.getUTCDay() || 7;
	utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
	const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
	const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
	return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}
