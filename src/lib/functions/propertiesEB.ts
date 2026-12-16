import { db } from '$lib/firebase_toggle';
import { addDoc, collection, deleteDoc, doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';
import type { EbColleague, Property } from '$lib/types';
import { toComaSep } from './format';
import { normalizeMatchText } from './propertyMatching';
import { sendWhatsApp } from './whatsapp';
import { detectAcceptedPaymentModes } from '$lib/parameters';

const MS_PER_DAY = 86_400_000;

function sanitizeDoc<T>(data: T): T {
	if (data === undefined) return null as any;
	if (data === null || typeof data !== 'object') return data;
	if (data instanceof Date || typeof (data as any).toMillis === 'function') return data;
	if (Array.isArray(data)) {
		return data.map(sanitizeDoc).filter((item) => item !== undefined) as any;
	}
	const clean: Record<string, any> = {};
	for (const [k, v] of Object.entries(data as Record<string, any>)) {
		if (v !== undefined) {
			clean[k] = sanitizeDoc(v);
		}
	}
	return clean as T;
}

function slugPart(raw: unknown): string {
	return normalizeMatchText(raw)
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '')
		.slice(0, 60);
}

export function buildColleagueKey(agencyName?: string, agentName?: string): string {
	const ag = slugPart(agencyName);
	const pe = slugPart(agentName);
	if (ag && pe) return `${ag}__${pe}`;
	return ag || pe || 'colega_eb';
}

export function resolveColleaguePhone(
	prop: Partial<Property> | null | undefined,
	colleagues: EbColleague[] = []
): string {
	if (!prop) return '';
	const direct = String(prop.agentPhone || '').trim();
	if (direct) return direct;

	const agency = normalizeMatchText(prop.agencyName);
	const agent = normalizeMatchText(prop.agentName);
	if (!agency && !agent) return '';

	const exact = colleagues.find(
		(c) =>
			normalizeMatchText(c.agencyName) === agency &&
			normalizeMatchText(c.agentName) === agent &&
			String(c.phone || '').trim() !== ''
	);
	if (exact) return exact.phone;

	if (agent) {
		const byAgent = colleagues.find(
			(c) => normalizeMatchText(c.agentName) === agent && String(c.phone || '').trim() !== ''
		);
		if (byAgent) return byAgent.phone;
	}

	if (agency) {
		const byAgency = colleagues.find(
			(c) => normalizeMatchText(c.agencyName) === agency && String(c.phone || '').trim() !== ''
		);
		if (byAgency) return byAgency.phone;
	}

	return '';
}

export async function saveColleaguePhone(
	prop: Partial<Property>,
	rawPhone: string
): Promise<{ phone: string; colleagueKey: string }> {
	const digits = String(rawPhone || '').replace(/\D/g, '');
	if (digits.length < 10) {
		throw new Error('Ingresa un número telefónico válido de al menos 10 dígitos.');
	}

	const ebDocId = String(prop.docId || prop.id || prop.public_id || '').trim();
	const agencyName = String(prop.agencyName || '').trim();
	const agentName = String(prop.agentName || '').trim();
	const colleagueKey = buildColleagueKey(agencyName, agentName);

	if (ebDocId) {
		await updateDoc(doc(db, 'propertiesEB', ebDocId), {
			agentPhone: digits
		});
	}

	await setDoc(
		doc(db, 'eb_colleagues', colleagueKey),
		{
			id: colleagueKey,
			agencyName,
			agentName,
			phone: digits,
			updatedAtMs: Date.now()
		},
		{ merge: true }
	);

	return { phone: digits, colleagueKey };
}

function resolvePlaceAndTitle(prop: Partial<Property>): string {
	const col =
		typeof prop.colonia === 'string' && prop.colonia.trim()
			? prop.colonia
			: typeof prop.location === 'string'
				? prop.location
				: prop.location?.name || '';
	const cleanCol = String(col || '')
		.replace(/,?\s*Chihuahua,?\s*Chihuahua/gi, '')
		.replace(/,?\s*Chihuahua/gi, '')
		.trim();
	const title = String(prop.title || '').trim();
	if (cleanCol && title) {
		return cleanCol.length <= 45 ? `${cleanCol} — ${title.slice(0, 55)}` : cleanCol;
	}
	return cleanCol || title || 'propiedad compartida';
}

function resolveAgentGreetingName(prop: Partial<Property>): string {
	const raw = String(prop.agentName || prop.agent || '').trim();
	if (!raw) return 'colega';
	return raw.split(/\s+/)[0] || 'colega';
}

export function buildColleagueWA1Message(prop: Partial<Property>): string {
	const firstName = resolveAgentGreetingName(prop);
	const ebCode = String(prop.public_id || prop.claveEB || prop.id || '').trim();
	const placeLabel = resolvePlaceAndTitle(prop);
	const priceNum = Number(prop.price || 0);
	const currency = String(prop.currency || 'MXN').trim();
	const priceStr = priceNum > 0 ? `$${toComaSep(priceNum)} ${currency}` : 'precio publicado';

	return `Hola ${firstName}, soy Enrique de Match Home. Vi tu propiedad compartida en EasyBroker (${ebCode} — ${placeLabel}, ${priceStr}) y tengo un cliente que hace match con este perfil. ¿Me confirmas por favor si sigue disponible y si me autorizas compartirle la información? ¡Gracias!`;
}

export function buildColleagueWA2Message(prop: Partial<Property>): string {
	const firstName = resolveAgentGreetingName(prop);
	const ebCode = String(prop.public_id || prop.claveEB || prop.id || '').trim();
	const placeLabel = resolvePlaceAndTitle(prop);

	return `Hola ${firstName}, soy Enrique de Match Home. Dando seguimiento a tu propiedad ${ebCode} (${placeLabel}) en EasyBroker: ¿me confirmas por favor si sigue disponible y al mismo precio para seguirla considerando con mis clientes? ¡Gracias!`;
}

export async function sendColleagueWhatsApp(
	prop: Partial<Property>,
	mode: 'wa1' | 'wa2',
	phone: string
): Promise<{ message: string; nowMs: number }> {
	const cleanPhone = String(phone || '').replace(/\D/g, '');
	if (cleanPhone.length < 10) {
		throw new Error('Se requiere un teléfono válido del compañero para enviar WhatsApp.');
	}

	const message = mode === 'wa1' ? buildColleagueWA1Message(prop) : buildColleagueWA2Message(prop);
	sendWhatsApp(cleanPhone, message);

	const nowMs = Date.now();
	const ebDocId = String(prop.docId || prop.id || prop.public_id || '').trim();

	if (ebDocId) {
		const patch: Record<string, any> = {
			agentPhone: cleanPhone
		};
		if (mode === 'wa1') {
			patch.waRequestedAtMs = nowMs;
			if (!prop.inL1) patch.eb_status = 'requested';
		} else {
			patch.waReconfirmedAtMs = nowMs;
		}
		await updateDoc(doc(db, 'propertiesEB', ebDocId), patch);
	}

	try {
		await addDoc(collection(db, 'binnacles'), {
			date: nowMs,
			comment: String(prop.public_id || ebDocId),
			to: `${prop.agencyName || 'Colega EB'}${prop.agentName ? ` · ${prop.agentName}` : ''} (${cleanPhone})`,
			action:
				mode === 'wa1'
					? 'WA colega (disponibilidad/autorización): '
					: 'WA colega (reconfirmación >30d): '
		});
	} catch (err) {
		console.warn('No se pudo registrar bitácora de WA a colega:', err);
	}

	return { message, nowMs };
}

export function getPropertyEBAgeDays(prop: Partial<Property>, nowMs = Date.now()): number | null {
	const rawTs = prop.ebPublishedAtMs || prop.created_at || prop.capturedAtMs;
	const ts = Number(rawTs || 0);
	if (!Number.isFinite(ts) || ts <= 0) return null;
	return Math.max(0, (nowMs - ts) / MS_PER_DAY);
}

export function needsEBReconfirmation(
	prop: Partial<Property>,
	thresholdDays = 30,
	nowMs = Date.now()
): boolean {
	const ageDays = getPropertyEBAgeDays(prop, nowMs);
	if (ageDays === null || ageDays < thresholdDays) return false;
	const lastReconfirm = Number(prop.waReconfirmedAtMs || 0);
	if (lastReconfirm > 0) {
		const daysSinceReconfirm = (nowMs - lastReconfirm) / MS_PER_DAY;
		return daysSinceReconfirm >= thresholdDays;
	}
	return true;
}

/**
 * Copia una propiedad de L2 (`propertiesEB`) hacia L1 (`properties`) como No Publicada
 * y deja la marca de agua `inL1: true` en `propertiesEB`.
 */
export async function moveEBToL1(prop: Partial<Property>): Promise<{ l1DocId: string; nowMs: number }> {
	const publicId = String(prop.public_id || prop.claveEB || prop.id || '').trim();
	const ebDocId = String(prop.docId || prop.id || publicId).trim();
	if (!publicId || !ebDocId) {
		throw new Error('La propiedad no tiene identificador válido para pasar a L1.');
	}

	const nowMs = Date.now();
	const agencyName = String(prop.agencyName || '').trim();
	const l1DocId = publicId;
	const detectedPaymentModes = detectAcceptedPaymentModes(
		`${prop.title || ''}\n${prop.description || ''}\n${(prop.features || []).join('\n')}\n${(prop.tags || []).join('\n')}`,
		Array.isArray(prop.acceptedPaymentModes) ? prop.acceptedPaymentModes : [],
		String(prop.operation_type || prop.selecTO || (prop as any).tipoOperacion || '')
	);

	const l1Payload = sanitizeDoc({
		...prop,
		acceptedPaymentModes: detectedPaymentModes,
		id: l1DocId,
		docId: l1DocId,
		public_id: publicId,
		clavePropiedad: publicId,
		claveEB: publicId,
		easybroker_id: publicId,
		source: 'synergy',
		procedencia: 'EB',
		sourceName: agencyName ? `Bolsa EB (${agencyName})` : 'Bolsa EB',
		isOwn: false,
		property_status: 'not_published',
		isPaused: true,
		pauseReason: 'No publicada',
		pauseNote: agencyName
			? `Colega EB: ${agencyName}${prop.agentName ? ` · ${prop.agentName}` : ''}`
			: 'Importada desde Bolsa EB (L2)',
		pausedAt: nowMs,
		fromPropertiesEB: true,
		ebSourceDocId: ebDocId,
		movedFromEBAtMs: nowMs,
		inL1: true,
		updated_at: new Date(nowMs).toISOString()
	});

	await setDoc(doc(db, 'properties', l1DocId), l1Payload, { merge: true });

	await updateDoc(doc(db, 'propertiesEB', ebDocId), {
		inL1: true,
		eb_status: 'in_l1',
		l1DocId,
		movedToL1AtMs: nowMs
	});

	try {
		await addDoc(collection(db, 'binnacles'), {
			date: nowMs,
			comment: publicId,
			to: agencyName || 'Bolsa EB',
			action: 'Propiedad EB pasada a L1 (No publicada): '
		});
	} catch {}

	return { l1DocId, nowMs };
}

/**
 * Regresa una propiedad de L1 (`properties`) a L2 (`propertiesEB`),
 * eliminándola de `properties` y quitando la marca de agua `inL1` en `propertiesEB`.
 */
export async function returnL1ToEB(prop: Partial<Property>): Promise<{ ebDocId: string }> {
	const l1DocId = String(prop.l1DocId || prop.docId || prop.id || prop.public_id || '').trim();
	const ebDocId = String(prop.ebSourceDocId || prop.docId || prop.id || prop.public_id || '').trim();
	if (!l1DocId) {
		throw new Error('No se encontró el ID de la propiedad en L1.');
	}

	await deleteDoc(doc(db, 'properties', l1DocId));

	if (ebDocId) {
		const ebRef = doc(db, 'propertiesEB', ebDocId);
		const ebSnap = await getDoc(ebRef);
		if (ebSnap.exists()) {
			const ebData = ebSnap.data();
			await updateDoc(ebRef, {
				inL1: false,
				l1DocId: null,
				movedToL1AtMs: null,
				eb_status: ebData?.waRequestedAtMs ? 'requested' : 'new'
			});
		}
	}

	try {
		await addDoc(collection(db, 'binnacles'), {
			date: Date.now(),
			comment: String(prop.public_id || l1DocId),
			to: String(prop.agencyName || 'Bolsa EB'),
			action: 'Propiedad regresada de L1 a L2: '
		});
	} catch {}

	return { ebDocId };
}
