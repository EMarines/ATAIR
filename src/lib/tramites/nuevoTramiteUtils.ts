/**
 * Utilidades puras para el alta estricta de expedientes desde el CRM (NuevoTramiteModal).
 * Cero imports de `$app/*` ni `$env/*` para pruebas directas en Node (`tsx`).
 */
import { sanitizeDriveFolderName } from './motorRequisitos';

export const MIN_CRM_SEARCH_CHARS = 3;

const SURNAME_PARTICLES = new Set([
	'de',
	'del',
	'la',
	'las',
	'los',
	'san',
	'santa',
	'da',
	'di',
	'van',
	'von'
]);

export function normalizeSearchText(raw?: string | null): string {
	return String(raw || '')
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/\s+/g, ' ')
		.trim();
}

function readLeadingSurnameTokens(tokens: string[]): string {
	if (tokens.length === 0) return '';
	const result: string[] = [];
	let i = 0;
	while (i < tokens.length) {
		const word = tokens[i];
		result.push(word);
		i += 1;
		if (!SURNAME_PARTICLES.has(word.toLowerCase())) {
			break;
		}
	}
	return result.join(' ');
}

function extractLastSurnameFromFullName(fullName: string): string {
	const tokens = fullName.split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return '';
	if (tokens.length === 1) return tokens[0];

	// Capturar el último token y cualquier partícula previa ("Jorge De la Torre" -> "De la Torre")
	let start = tokens.length - 1;
	while (start > 0 && SURNAME_PARTICLES.has(tokens[start - 1].toLowerCase())) {
		start -= 1;
	}
	return tokens.slice(start).join(' ');
}

export function extractPrimarySurname(
	contact: { name?: string; lastname?: string } | null | undefined
): string {
	if (!contact) return '';
	const rawLast = String(contact.lastname || '')
		.replace(/\s+/g, ' ')
		.trim();
	if (rawLast) {
		return readLeadingSurnameTokens(rawLast.split(' ').filter(Boolean));
	}

	const rawName = String(contact.name || '')
		.replace(/\s+/g, ' ')
		.trim();
	return extractLastSurnameFromFullName(rawName);
}

export function buildAutoFolderName(
	buyer: { name?: string; lastname?: string } | null | undefined,
	seller: { name?: string; lastname?: string } | null | undefined
): string {
	const buyerSurname = extractPrimarySurname(buyer);
	const sellerSurname = extractPrimarySurname(seller);
	if (!buyerSurname || !sellerSurname) return '';
	return sanitizeDriveFolderName(`${buyerSurname} - ${sellerSurname}`);
}

export function filterCrmContacts<
	T extends {
		id?: string;
		name?: string;
		lastname?: string;
		telephon?: string;
		phoneLast10?: string;
		email?: string;
	}
>(contacts: T[], query: string, limit = 12): { active: boolean; results: T[] } {
	const q = normalizeSearchText(query);
	if (q.length < MIN_CRM_SEARCH_CHARS) {
		return { active: false, results: [] };
	}

	const qDigits = q.replace(/\D/g, '');
	const results: T[] = [];

	for (const c of contacts || []) {
		if (!c) continue;
		const full = normalizeSearchText(
			`${c.name || ''} ${c.lastname || ''} ${c.email || ''} ${c.telephon || ''} ${c.phoneLast10 || ''}`
		);
		const phoneDigits = `${c.telephon || ''}${c.phoneLast10 || ''}`.replace(/\D/g, '');
		const matchText = full.includes(q);
		const matchDigits = qDigits.length >= 3 && phoneDigits.includes(qDigits);

		if (matchText || matchDigits) {
			results.push(c);
			if (results.length >= limit) break;
		}
	}

	return { active: true, results };
}

function getPropLocationObject(p: Record<string, any>): Record<string, any> | null {
	return p?.location && typeof p.location === 'object' ? p.location : null;
}

export function getPropertyDisplayLocation(p: Record<string, any>): string {
	const locObj = getPropLocationObject(p);
	const locStr = typeof p?.location === 'string' ? p.location : '';
	return String(p?.colonia || p?.neighborhood || locObj?.name || locStr || '').trim();
}

export function filterCrmProperties<T extends Record<string, any>>(
	properties: T[],
	query: string,
	limit = 12
): { active: boolean; results: T[] } {
	const q = normalizeSearchText(query);
	if (q.length < MIN_CRM_SEARCH_CHARS) {
		return { active: false, results: [] };
	}

	const results: T[] = [];
	for (const p of properties || []) {
		if (!p) continue;
		const locObj = getPropLocationObject(p);
		const locStr = typeof p.location === 'string' ? p.location : '';
		const haystack = normalizeSearchText(
			[
				p.title,
				p.public_id,
				p.claveMH,
				p.claveEB,
				p.clavePropiedad,
				p.colonia,
				p.neighborhood,
				locStr,
				locObj?.name,
				locObj?.street,
				p.street,
				p.calle
			]
				.filter(Boolean)
				.join(' ')
		);

		if (haystack.includes(q)) {
			results.push(p);
			if (results.length >= limit) break;
		}
	}

	return { active: true, results };
}

export interface PropertyAutofillData {
	propertyId: string;
	title: string;
	clave: string;
	calle: string;
	numeroOficial: string;
	colonia: string;
	codigoPostal: string;
	ciudad: string;
	precioORenta: number;
	superficieTerrenoM2: number;
	superficieConstruccionM2: number;
}

function toPositiveNumber(raw: unknown): number {
	if (typeof raw === 'number') {
		return Number.isFinite(raw) && raw > 0 ? raw : 0;
	}
	if (typeof raw === 'string') {
		const cleaned = raw.replace(/[^0-9.]/g, '');
		const n = Number(cleaned);
		return Number.isFinite(n) && n > 0 ? n : 0;
	}
	return 0;
}

export function extractPropertyAutofill(p: Record<string, any>): PropertyAutofillData {
	const locObj = getPropLocationObject(p);
	const propertyId = String(p?.docId || p?.id || p?.public_id || '').trim();
	const title = String(p?.title || p?.nameProperty || '').trim();
	const clave = String(p?.claveMH || p?.claveEB || p?.public_id || p?.clavePropiedad || '').trim();

	const colonia = getPropertyDisplayLocation(p);
	const calle = String(locObj?.street || p?.street || p?.calle || title || '').trim();
	const numeroOficial = String(locObj?.exterior_number || p?.exterior_number || p?.numeroOficial || '').trim();
	const codigoPostal = String(locObj?.postal_code || p?.postal_code || p?.codigoPostal || '').trim();
	const ciudad = String(p?.ciudad || p?.city || 'Chihuahua').trim() || 'Chihuahua';

	const opAmount = Array.isArray(p?.operations) ? toPositiveNumber(p.operations[0]?.amount) : 0;
	const precioORenta = toPositiveNumber(p?.price) || opAmount || toPositiveNumber(p?.budget);

	const superficieTerrenoM2 =
		toPositiveNumber(p?.lot_size) || toPositiveNumber(p?.areaTotal) || toPositiveNumber(p?.terreno);
	const superficieConstruccionM2 =
		toPositiveNumber(p?.construction_size) ||
		toPositiveNumber(p?.areaBuilding) ||
		toPositiveNumber(p?.construccion);

	return {
		propertyId,
		title,
		clave,
		calle,
		numeroOficial,
		colonia,
		codigoPostal,
		ciudad,
		precioORenta,
		superficieTerrenoM2,
		superficieConstruccionM2
	};
}
