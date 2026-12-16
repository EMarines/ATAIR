import { db } from '$lib/firebase_toggle';
import { addDoc, collection, deleteDoc, doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';
import type { Property, WaGroupSettings } from '$lib/types';
import { toComaSep } from './format';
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

export function buildWaColleagueWA1Message(prop: Partial<Property>): string {
	const firstName = resolveAgentGreetingName(prop);
	const groupLabel = prop.waGroupName ? ` en el grupo "${prop.waGroupName}"` : ' en el grupo de WhatsApp';
	const placeLabel = resolvePlaceAndTitle(prop);
	const priceNum = Number(prop.price || 0);
	const currency = String(prop.currency || 'MXN').trim();
	const priceStr = priceNum > 0 ? `$${toComaSep(priceNum)} ${currency}` : 'precio publicado';

	return `Hola ${firstName}, soy Enrique de Match Home. Vi la propiedad que compartiste${groupLabel} (${placeLabel}, ${priceStr}) y tengo un cliente que hace match con este perfil. ¿Me confirmas por favor si sigue disponible y si me autorizas compartirle la información? ¡Gracias!`;
}

export function buildWaColleagueWA2Message(prop: Partial<Property>): string {
	const firstName = resolveAgentGreetingName(prop);
	const code = String(prop.public_id || prop.id || '').trim();
	const placeLabel = resolvePlaceAndTitle(prop);

	return `Hola ${firstName}, soy Enrique de Match Home. Dando seguimiento a la propiedad que compartiste (${code ? `${code} — ` : ''}${placeLabel}): ¿me confirmas por favor si sigue disponible y al mismo precio para seguirla considerando con mis clientes? ¡Gracias!`;
}

export async function sendWaColleagueWhatsApp(
	prop: Partial<Property>,
	mode: 'wa1' | 'wa2',
	phone?: string
): Promise<{ message: string; nowMs: number }> {
	const rawPhone = phone || prop.agentPhone || '';
	const cleanPhone = String(rawPhone).replace(/\D/g, '');
	if (cleanPhone.length < 10) {
		throw new Error('No se encontró un teléfono válido del colega para enviar WhatsApp.');
	}

	const message = mode === 'wa1' ? buildWaColleagueWA1Message(prop) : buildWaColleagueWA2Message(prop);
	sendWhatsApp(cleanPhone, message);

	const nowMs = Date.now();
	const waDocId = String(prop.docId || prop.id || prop.public_id || '').trim();

	if (waDocId) {
		const patch: Record<string, any> = {
			agentPhone: cleanPhone
		};
		if (mode === 'wa1') {
			patch.waRequestedAtMs = nowMs;
			if (!prop.inL1) patch.wa_status = 'requested';
		} else {
			patch.waReconfirmedAtMs = nowMs;
		}
		await updateDoc(doc(db, 'propertiesWA', waDocId), patch);
	}

	try {
		await addDoc(collection(db, 'binnacles'), {
			date: nowMs,
			comment: String(prop.public_id || waDocId),
			to: `${prop.waGroupName || 'Grupo WA'}${prop.agentName ? ` · ${prop.agentName}` : ''} (${cleanPhone})`,
			action:
				mode === 'wa1'
					? 'WA colega grupo (disponibilidad/autorización): '
					: 'WA colega grupo (reconfirmación >30d): '
		});
	} catch (err) {
		console.warn('No se pudo registrar bitácora de WA a colega de grupo:', err);
	}

	return { message, nowMs };
}

export function getPropertyWAAgeDays(prop: Partial<Property>, nowMs = Date.now()): number | null {
	const rawTs = prop.waPublishedAtMs || prop.capturedAtMs || prop.created_at;
	const ts = Number(rawTs || 0);
	if (!Number.isFinite(ts) || ts <= 0) return null;
	return Math.max(0, (nowMs - ts) / MS_PER_DAY);
}

export function needsWAReconfirmation(
	prop: Partial<Property>,
	thresholdDays = 30,
	nowMs = Date.now()
): boolean {
	if (prop.wa_status === 'dismissed') return false;
	const ageDays = getPropertyWAAgeDays(prop, nowMs);
	if (ageDays === null || ageDays < thresholdDays) return false;
	const lastReconfirm = Number(prop.waReconfirmedAtMs || 0);
	if (lastReconfirm > 0) {
		const daysSinceReconfirm = (nowMs - lastReconfirm) / MS_PER_DAY;
		return daysSinceReconfirm >= thresholdDays;
	}
	return true;
}

/**
 * Copia una propiedad de L2 (`propertiesWA`) hacia L1 (`properties`) como No Publicada
 * y deja la marca de agua `inL1: true` en `propertiesWA`.
 */
export async function moveWAToL1(prop: Partial<Property>): Promise<{ l1DocId: string; nowMs: number }> {
	const publicId = String(prop.public_id || prop.id || prop.docId || '').trim();
	const waDocId = String(prop.docId || prop.id || publicId).trim();
	if (!publicId || !waDocId) {
		throw new Error('La propiedad no tiene identificador válido para pasar a L1.');
	}

	const nowMs = Date.now();
	const groupName = String(prop.waGroupName || 'Grupo WA').trim();
	const l1DocId = publicId;
	const detectedPaymentModes = detectAcceptedPaymentModes(
		`${prop.title || ''}\n${prop.description || ''}\n${prop.waRawText || ''}`,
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
		source: 'synergy',
		procedencia: 'WA',
		sourceName: `Grupo WA (${groupName})`,
		isOwn: false,
		property_status: 'not_published',
		isPaused: true,
		pauseReason: 'No publicada',
		pauseNote: `Grupo WA: ${groupName}${prop.agentName ? ` · ${prop.agentName}` : ''}`,
		pausedAt: nowMs,
		fromPropertiesWA: true,
		waSourceDocId: waDocId,
		movedFromWAAtMs: nowMs,
		inL1: true,
		updated_at: new Date(nowMs).toISOString()
	});

	await setDoc(doc(db, 'properties', l1DocId), l1Payload, { merge: true });

	await updateDoc(doc(db, 'propertiesWA', waDocId), {
		inL1: true,
		wa_status: 'in_l1',
		l1DocId,
		movedToL1AtMs: nowMs
	});

	try {
		await addDoc(collection(db, 'binnacles'), {
			date: nowMs,
			comment: publicId,
			to: `${groupName}${prop.agentName ? ` · ${prop.agentName}` : ''}`,
			action: 'Propiedad WA pasada a L1 (No publicada): '
		});
	} catch {}

	return { l1DocId, nowMs };
}

/**
 * Regresa una propiedad de L1 (`properties`) a L2 (`propertiesWA`),
 * eliminándola de `properties` y quitando la marca de agua `inL1` en `propertiesWA`.
 */
export async function returnL1ToWA(prop: Partial<Property>): Promise<{ waDocId: string }> {
	const l1DocId = String(prop.l1DocId || prop.docId || prop.id || prop.public_id || '').trim();
	const waDocId = String(prop.waSourceDocId || prop.docId || prop.id || prop.public_id || '').trim();
	if (!l1DocId) {
		throw new Error('No se encontró el ID de la propiedad en L1.');
	}

	await deleteDoc(doc(db, 'properties', l1DocId));

	if (waDocId) {
		const waRef = doc(db, 'propertiesWA', waDocId);
		const waSnap = await getDoc(waRef);
		if (waSnap.exists()) {
			const waData = waSnap.data();
			await updateDoc(waRef, {
				inL1: false,
				l1DocId: null,
				movedToL1AtMs: null,
				wa_status: waData?.waRequestedAtMs ? 'requested' : 'new'
			});
		}
	}

	try {
		await addDoc(collection(db, 'binnacles'), {
			date: Date.now(),
			comment: String(prop.public_id || l1DocId),
			to: String(prop.waGroupName || 'Grupo WA'),
			action: 'Propiedad regresada de L1 a L2 WA: '
		});
	} catch {}

	return { waDocId };
}

export async function dismissWAProperty(prop: Partial<Property>): Promise<void> {
	const waDocId = String(prop.docId || prop.id || prop.public_id || '').trim();
	if (!waDocId) return;
	await updateDoc(doc(db, 'propertiesWA', waDocId), {
		wa_status: 'dismissed',
		dismissedAtMs: Date.now()
	});
}

export async function restoreWAProperty(prop: Partial<Property>): Promise<void> {
	const waDocId = String(prop.docId || prop.id || prop.public_id || '').trim();
	if (!waDocId) return;
	const nextStatus = prop.inL1 ? 'in_l1' : prop.waRequestedAtMs ? 'requested' : 'new';
	await updateDoc(doc(db, 'propertiesWA', waDocId), {
		wa_status: nextStatus,
		dismissedAtMs: null
	});
}

export async function saveWaGroupSettings(settings: Partial<WaGroupSettings>): Promise<void> {
	await setDoc(
		doc(db, 'wa_group_config', 'settings'),
		sanitizeDoc({
			...settings,
			updatedAtMs: Date.now()
		}),
		{ merge: true }
	);
}
