import type { Property } from '$lib/types';
import { toComaSep } from './format';
import {
	getPropertyInventoryPriority,
	getPropertySynergyLevel,
	isPausedProperty
} from './propertyMatching';
import { formatZona, tagToFeatures } from './tagConverters';

export const MARKETPLACE_CREATE_PROPERTY_URL = 'https://www.facebook.com/marketplace/create/rental';
export const MARKETPLACE_CREATE_GENERAL_URL = 'https://www.facebook.com/marketplace/create';

export type MarketplaceTier = 'MH' | 'EB' | 'S1' | 'S2' | 'S3' | 'OTHER';

export interface MarketplaceEligibility {
	allowed: boolean;
	tier: MarketplaceTier;
	label: string;
	reason?: string;
}

export interface MarketplacePackage {
	title: string;
	copy: string;
	operation: 'Venta' | 'Renta';
	propertyType: string;
	price: number;
	bedrooms: number;
	bathrooms: number;
	halfBathrooms: number;
	parkingSpaces: number;
	constructionM2: number;
	lotM2: number;
	location: string;
	zona: string;
}

export function checkMarketplaceEligibility(prop: Partial<Property> | any): MarketplaceEligibility {
	if (!prop) {
		return {
			allowed: false,
			tier: 'OTHER',
			label: 'Propiedad no disponible',
			reason: 'No hay datos de propiedad cargados.'
		};
	}

	if (isPausedProperty(prop)) {
		return {
			allowed: false,
			tier: 'OTHER',
			label: 'Propiedad en pausa / cuarentena',
			reason: `Esta propiedad está en pausa${prop.pauseReason ? ` (${prop.pauseReason})` : ''}. Reactívala antes de publicarla en Marketplace.`
		};
	}

	const synergyLevel = getPropertySynergyLevel(prop);
	if (synergyLevel === 'S1') {
		return {
			allowed: true,
			tier: 'S1',
			label: 'Sinergia 1 (S1) · Publicable sin marca de agua'
		};
	}
	if (synergyLevel === 'S2') {
		return {
			allowed: false,
			tier: 'S2',
			label: 'Sinergia 2 (S2) · No publicable',
			reason:
				'Propiedad de red externa (S2): solo autorizada para envío directo 1 a 1 a clientes, NO publicar en Marketplace.'
		};
	}
	if (synergyLevel === 'S3') {
		return {
			allowed: false,
			tier: 'S3',
			label: 'Sinergia 3 (S3) · No publicable',
			reason: 'Propiedad S3 (con marca de agua): prohibida para publicación en Marketplace.'
		};
	}

	const priority = getPropertyInventoryPriority(prop);
	if (priority === 1) {
		return {
			allowed: true,
			tier: 'MH',
			label: 'Propia Match Home (MH) · Fotos limpias'
		};
	}
	if (priority === 2) {
		return {
			allowed: true,
			tier: 'EB',
			label: 'EasyBroker (EB) · Fotos limpias'
		};
	}

	return {
		allowed: false,
		tier: 'OTHER',
		label: 'Sinergia sin clasificar',
		reason: 'Clasifica la propiedad como MH, EB o S1 antes de publicarla en Marketplace.'
	};
}

function pushPhotoUrl(target: Set<string>, raw: unknown, maxPhotos: number) {
	if (target.size >= maxPhotos || !raw) return;
	const candidate =
		typeof raw === 'string'
			? raw.trim()
			: typeof (raw as any)?.url === 'string'
				? (raw as any).url.trim()
				: typeof (raw as any)?.src === 'string'
					? (raw as any).src.trim()
					: '';
	if (!candidate) return;
	if (!/^https?:\/\//i.test(candidate)) return;
	if (candidate.includes('/placeholder-property.png')) return;
	target.add(candidate);
}

export function extractCleanPropertyPhotos(
	prop: Partial<Property> | any,
	maxPhotos: number = 20
): string[] {
	if (!prop) return [];
	const urls = new Set<string>();

	const arrayFields = [prop.property_images, prop.images, prop.fotos, prop.photos];
	for (const list of arrayFields) {
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			pushPhotoUrl(urls, item, maxPhotos);
			if (urls.size >= maxPhotos) break;
		}
	}

	const singleFields = [
		prop.title_image_full,
		prop.title_image_thumb,
		prop.urlImage,
		prop.imagenPrincipal,
		prop.imagen
	];
	for (const single of singleFields) {
		pushPhotoUrl(urls, single, maxPhotos);
	}

	return Array.from(urls).slice(0, maxPhotos);
}

const AGENCY_PROHIBITED_REGEX =
	/\b(match\s*home|matchhome|re\s*\/\s*max|remax|century\s*21|keller\s*williams|coldwell\s*banker)\b/gi;

export function sanitizeMarketplaceText(raw: string): string {
	if (!raw) return '';
	return raw
		.replace(/<[^>]*>?/gm, ' ')
		.replace(/https?:\/\/\S+/gi, ' ')
		.replace(/\bwww\.\S+/gi, ' ')
		.replace(/\bwa\.me\/\S+/gi, ' ')
		.replace(/\b[a-z0-9.-]+\.(?:com|mx|app|net|org|io)(?:\/\S*)?/gi, ' ')
		.replace(AGENCY_PROHIBITED_REGEX, '')
		.replace(/[ \t]+/g, ' ')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

function cleanLocationName(prop: Partial<Property> | any): string {
	if (!prop) return '';
	let rawStr = '';
	if (typeof prop.colonia === 'string' && prop.colonia.trim()) {
		rawStr = prop.colonia;
	} else if (typeof prop.location === 'string' && prop.location.trim()) {
		rawStr = prop.location;
	} else if (prop.location && typeof prop.location === 'object' && prop.location?.name) {
		rawStr = prop.location.name;
	} else if (typeof prop.direccion === 'string' && prop.direccion.trim()) {
		rawStr = prop.direccion;
	} else if (typeof prop.ubicacion === 'string' && prop.ubicacion.trim()) {
		rawStr = prop.ubicacion;
	}

	return rawStr
		.replace(/,?\s*Chihuahua,?\s*Chihuahua/gi, '')
		.replace(/,?\s*Chihuahua/gi, '')
		.replace(/^colonia\s+/i, '')
		.replace(/^col\.?\s+/i, '')
		.replace(/\s+/g, ' ')
		.trim();
}

export function buildMarketplacePackage(prop: Partial<Property> | any): MarketplacePackage {
	if (!prop) {
		return {
			title: 'Propiedad en Chihuahua',
			copy: '',
			operation: 'Venta',
			propertyType: 'Propiedad',
			price: 0,
			bedrooms: 0,
			bathrooms: 0,
			halfBathrooms: 0,
			parkingSpaces: 0,
			constructionM2: 0,
			lotM2: 0,
			location: '',
			zona: ''
		};
	}

	const isRental =
		prop.selecTO === 'rental' ||
		prop.selecTO === 'rent' ||
		String(prop.tipoOperacion || '').toLowerCase() === 'renta' ||
		prop.operation_type === 'rental';

	const operation: 'Venta' | 'Renta' = isRental ? 'Renta' : 'Venta';
	const propertyType = sanitizeMarketplaceText(String(prop.property_type || 'Propiedad')) || 'Propiedad';
	const location = sanitizeMarketplaceText(cleanLocationName(prop));
	const zona = sanitizeMarketplaceText(formatZona(prop) || '');
	const price = Number(prop.price || 0);
	const bedrooms = Number(prop.bedrooms || 0);
	const bathrooms = Number(prop.bathrooms || 0);
	const halfBathrooms = Number(prop.half_bathrooms || 0);
	const parkingSpaces = Number(prop.parking_spaces || 0);
	const constructionM2 = Number(prop.construction_size || 0);
	const lotM2 = Number(prop.lot_size || 0);

	const title = location
		? `${propertyType} en ${operation} · Col. ${location} · Chihuahua`
		: `${propertyType} en ${operation} · Chihuahua`;

	const priceStr = price > 0 ? `$${toComaSep(price)} MXN` : 'Precio a consultar';
	const locationLine = location
		? `Col. ${location}${zona && !location.toLowerCase().includes(zona.toLowerCase()) ? ` (Zona ${zona})` : ''}, Chihuahua`
		: zona
			? `Zona ${zona}, Chihuahua`
			: 'Chihuahua, Chih.';

	const specs: string[] = [];
	if (bedrooms > 0) specs.push(`🛏️ ${bedrooms} Recámara${bedrooms === 1 ? '' : 's'}`);
	if (bathrooms > 0) specs.push(`🚿 ${bathrooms} Baño${bathrooms === 1 ? '' : 's'}`);
	if (halfBathrooms > 0) specs.push(`🚽 ${halfBathrooms} Medio${halfBathrooms === 1 ? '' : 's'} baño${halfBathrooms === 1 ? '' : 's'}`);
	if (parkingSpaces > 0) specs.push(`🚗 ${parkingSpaces} Estacionamiento${parkingSpaces === 1 ? '' : 's'}`);
	if (constructionM2 > 0) specs.push(`📐 ${constructionM2} m² de construcción`);
	if (lotM2 > 0) specs.push(`🌳 ${lotM2} m² de terreno`);

	const amenidades = tagToFeatures(prop.tags || []);
	const rawDesc = sanitizeMarketplaceText(String(prop.description || prop.public_description || ''));
	const shortDesc = rawDesc.length > 600 ? `${rawDesc.slice(0, 597).trim()}...` : rawDesc;

	const lines: string[] = [
		`🏡 ${title.toUpperCase()}`,
		`💰 ${priceStr} | 📍 ${locationLine}`
	];

	if (specs.length > 0) {
		lines.push('', ...specs);
	}
	if (amenidades.length > 0) {
		lines.push('', `✨ Amenidades: ${amenidades.join(', ')}`);
	}
	if (shortDesc) {
		lines.push('', shortDesc);
	}

	lines.push('', '💬 Escríbeme mensaje directo aquí en Marketplace para más detalles o agendar cita.');

	return {
		title,
		copy: lines.join('\n'),
		operation,
		propertyType,
		price,
		bedrooms,
		bathrooms,
		halfBathrooms,
		parkingSpaces,
		constructionM2,
		lotM2,
		location,
		zona
	};
}
