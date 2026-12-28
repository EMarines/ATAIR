import type { Firestore } from 'firebase-admin/firestore';
import type { Property } from '$lib/types';
import { normalizeProperty } from '$lib/functions/normalizeProperty';
import { isEvaRecommendableProperty } from '$lib/server/evaV2Core';

export const EVA_CATALOG_CACHE_TTL_MS = 120_000;

let cachedCatalog: Property[] | null = null;
let cachedAtMs = 0;

/**
 * Carga el catálogo L1 (`properties`) con caché en memoria de 120s para evitar lecturas masivas
 * por cada turno de WhatsApp.
 */
export async function loadEvaCatalogCached(
	db: Firestore,
	nowMs = Date.now()
): Promise<Property[]> {
	if (cachedCatalog && nowMs - cachedAtMs < EVA_CATALOG_CACHE_TTL_MS) {
		return cachedCatalog;
	}

	const snap = await db.collection('properties').get();
	const normalized: Property[] = snap.docs.map((docSnap) =>
		normalizeProperty(docSnap.data(), docSnap.id)
	);

	cachedCatalog = normalized;
	cachedAtMs = nowMs;
	return normalized;
}

/**
 * Revalida directamente en Firestore que las propiedades candidatas seleccionadas del caché
 * sigan disponibles y dentro del nivel permitido (`MH`, `EB`, `S1`) antes de enviarlas al lead.
 */
export async function verifyPropertiesStillAvailable(
	db: Firestore,
	candidates: Property[]
): Promise<Property[]> {
	if (!Array.isArray(candidates) || candidates.length === 0) return [];

	const checks = await Promise.allSettled(
		candidates.map(async (candidate) => {
			const docId = String(candidate.docId || candidate.id || '').trim();
			if (!docId) return null;
			const snap = await db.collection('properties').doc(docId).get();
			if (!snap.exists) return null;
			const fresh = normalizeProperty(snap.data(), snap.id);
			return isEvaRecommendableProperty(fresh) ? fresh : null;
		})
	);

	const verified: Property[] = [];
	for (const res of checks) {
		if (res.status === 'fulfilled' && res.value) {
			verified.push(res.value);
		}
	}
	return verified;
}
