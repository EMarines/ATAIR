export interface RawWaGroupMessage {
	id: string;
	groupJid: string;
	groupName?: string;
	senderPhone: string;
	senderName?: string;
	isFromMe?: boolean;
	timestampMs: number;
	text?: string;
	caption?: string;
	mediaType?: string;
	mimeType?: string;
	fileSha256?: string;
	mediaPath?: string;
	mediaUrl?: string;
	filename?: string;
	isSticker?: boolean;
	isAudio?: boolean;
}

export interface WaGroupImageRef {
	messageId: string;
	mediaPath?: string;
	mediaUrl?: string;
	mimeType?: string;
	fileSha256?: string;
	filename?: string;
}

export interface WaGroupBundle {
	groupJid: string;
	groupName: string;
	senderPhone: string;
	senderName: string;
	timestampMs: number;
	messageIds: string[];
	mediaSha256s: string[];
	rawText: string;
	urls: string[];
	imageRefs: WaGroupImageRef[];
}

export interface SemanticDuplicateCandidate {
	agentPhone?: string;
	colonia?: string;
	price?: number | null;
	title?: string;
	timestampMs?: number;
}

export interface ExistingWaDocForDedup {
	docId: string;
	agentPhone?: string;
	colonia?: string;
	price?: number | null;
	title?: string;
	waPublishedAtMs?: number | null;
	capturedAtMs?: number | null;
	created_at?: number | string | null;
}

const MS_PER_DAY = 86_400_000;

const SOCIAL_DOMAINS = [
	'facebook.com',
	'fb.watch',
	'fb.me',
	'instagram.com',
	'tiktok.com',
	'vm.tiktok.com',
	'youtube.com',
	'youtu.be',
	'zoom.us',
	'teams.microsoft.com',
	'meet.google.com',
	'whatsapp.com',
	'wa.me'
];

const SHORT_GREETING_RE =
	/^(hola+|buen(?:os|as)?\s*(?:d[ií]as|tardes|noches)|gracias|ok+|okey|si+|sii+|no+|listo|saludos|bendiciones|excelente|perfecto|te\s+envi[eé]|ya\s+se\s+(?:vendi[oó]|rent[oó])|disponible\??)[\s!?.🙏👍🏻🙌🏼]*$/i;

/**
 * Extrae los últimos 10 dígitos de un número telefónico o JID de WhatsApp.
 */
export function normalizePhone10(raw: unknown): string {
	const clean = String(raw ?? '')
		.split('@')[0]
		.replace(/\D/g, '');
	return clean.length >= 10 ? clean.slice(-10) : clean;
}

/**
 * Normaliza texto para comparación semántica sin acentos ni signos.
 */
export function normalizeSemanticText(raw: unknown): string {
	return String(raw ?? '')
		.toLowerCase()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-z0-9\s]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * Extrae todas las URLs http(s) presentes en un texto.
 */
export function extractAllUrls(text: string): string[] {
	const matches = String(text || '').match(/https?:\/\/[^\s"'<>)\]]+/gi);
	if (!matches) return [];
	return Array.from(new Set(matches.map((u) => u.replace(/[.,;!?]+$/, '').trim()).filter(Boolean)));
}

/**
 * Devuelve true si la URL pertenece a una red social o sala de videollamada no scrapeable.
 */
export function isSocialOrMeetingUrl(rawUrl: string): boolean {
	try {
		const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
		return SOCIAL_DOMAINS.some((dom) => host === dom || host.endsWith(`.${dom}`));
	} catch {
		return false;
	}
}

/**
 * Devuelve URLs de portales inmobiliarios abiertos (EasyBroker, Pincali, sitios propios, etc.).
 */
export function extractNonSocialUrls(text: string): string[] {
	return extractAllUrls(text).filter((u) => !isSocialOrMeetingUrl(u));
}

/**
 * Detecta si un mensaje/paquete solo contiene enlaces de redes sociales sin ficha ni imágenes.
 */
export function isSocialOnlyPost(text: string, hasImages: boolean): boolean {
	if (hasImages) return false;
	const allUrls = extractAllUrls(text);
	if (allUrls.length === 0) return false;
	const nonSocial = allUrls.filter((u) => !isSocialOrMeetingUrl(u));
	if (nonSocial.length > 0) return false;

	const textWithoutUrls = String(text || '')
		.replace(/https?:\/\/[^\s"'<>)\]]+/gi, '')
		.replace(/\s+/g, ' ')
		.trim();
	// Si además del link de Facebook trae una ficha real larga (>= 60 chars y dígitos de precio/m2), permitir evaluarlo.
	if (textWithoutUrls.length >= 60 && /\d/.test(textWithoutUrls)) {
		return false;
	}
	return true;
}

/**
 * Determina si un mensaje individual de grupo es ruido sin valor para extracción inmobiliaria.
 */
export function isNoiseMessage(msg: RawWaGroupMessage): boolean {
	if (!msg) return true;
	if (msg.isFromMe) return true;

	const mime = String(msg.mimeType || '').toLowerCase();
	const mType = String(msg.mediaType || '').toLowerCase();

	if (msg.isSticker || mType === 'sticker' || mime === 'image/webp') {
		return true;
	}
	if (msg.isAudio || mType === 'audio' || mType === 'ptt' || mime.startsWith('audio/')) {
		return true;
	}

	const combinedText = `${msg.text || ''} ${msg.caption || ''}`.replace(/\s+/g, ' ').trim();
	const hasImage =
		Boolean(msg.mediaPath || msg.mediaUrl) &&
		(mType === 'image' || mime.startsWith('image/') || !mType);

	if (hasImage) return false;
	if (!combinedText) return true;

	const urls = extractAllUrls(combinedText);
	if (urls.length > 0) return false;

	if (combinedText.length <= 12) return true;
	if (SHORT_GREETING_RE.test(combinedText)) return true;

	return false;
}

/**
 * Agrupa mensajes en ráfaga del mismo remitente dentro del mismo grupo en una ventana de tiempo (default 2 min).
 */
export function bundleGroupMessages(
	messages: RawWaGroupMessage[],
	windowMs = 120_000
): WaGroupBundle[] {
	const filtered = (messages || []).filter((m) => !isNoiseMessage(m));
	if (filtered.length === 0) return [];

	const sorted = [...filtered].sort((a, b) => Number(a.timestampMs || 0) - Number(b.timestampMs || 0));
	const bundles: WaGroupBundle[] = [];

	for (const msg of sorted) {
		const senderPhone = normalizePhone10(msg.senderPhone);
		const groupJid = String(msg.groupJid || '').trim();
		if (!groupJid || senderPhone.length < 10) continue;

		const ts = Number(msg.timestampMs || Date.now());
		const msgText = [msg.text, msg.caption]
			.map((s) => String(s || '').trim())
			.filter(Boolean)
			.join('\n');

		const mType = String(msg.mediaType || '').toLowerCase();
		const mime = String(msg.mimeType || '').toLowerCase();
		const isImage =
			Boolean(msg.mediaPath || msg.mediaUrl) &&
			(mType === 'image' || mime.startsWith('image/') || !mType);

		const lastBundle = bundles.findLast
			? bundles.findLast((b) => b.groupJid === groupJid && b.senderPhone === senderPhone)
			: [...bundles].reverse().find((b) => b.groupJid === groupJid && b.senderPhone === senderPhone);

		if (lastBundle && Math.abs(ts - lastBundle.timestampMs) <= windowMs) {
			if (msg.id && !lastBundle.messageIds.includes(msg.id)) {
				lastBundle.messageIds.push(msg.id);
			}
			if (msg.fileSha256 && !lastBundle.mediaSha256s.includes(msg.fileSha256)) {
				lastBundle.mediaSha256s.push(msg.fileSha256);
			}
			if (msgText && !lastBundle.rawText.includes(msgText)) {
				lastBundle.rawText = lastBundle.rawText ? `${lastBundle.rawText}\n${msgText}` : msgText;
			}
			for (const u of extractAllUrls(msgText)) {
				if (!lastBundle.urls.includes(u)) lastBundle.urls.push(u);
			}
			if (isImage) {
				lastBundle.imageRefs.push({
					messageId: msg.id,
					mediaPath: msg.mediaPath,
					mediaUrl: msg.mediaUrl,
					mimeType: msg.mimeType || 'image/jpeg',
					fileSha256: msg.fileSha256,
					filename: msg.filename
				});
			}
			if (ts > lastBundle.timestampMs) {
				lastBundle.timestampMs = ts;
			}
			if (!lastBundle.senderName && msg.senderName) {
				lastBundle.senderName = msg.senderName;
			}
		} else {
			bundles.push({
				groupJid,
				groupName: String(msg.groupName || groupJid.replace('@g.us', '')).trim(),
				senderPhone,
				senderName: String(msg.senderName || 'Colega WA').trim(),
				timestampMs: ts,
				messageIds: msg.id ? [msg.id] : [],
				mediaSha256s: msg.fileSha256 ? [msg.fileSha256] : [],
				rawText: msgText,
				urls: extractAllUrls(msgText),
				imageRefs: isImage
					? [
							{
								messageId: msg.id,
								mediaPath: msg.mediaPath,
								mediaUrl: msg.mediaUrl,
								mimeType: msg.mimeType || 'image/jpeg',
								fileSha256: msg.fileSha256,
								filename: msg.filename
							}
						]
					: []
			});
		}
	}

	return bundles;
}

/**
 * Genera un ID determinístico WA-XXXXXXXX a partir de una semilla (sha256, clave EB o messageId).
 */
export function buildWaPropertyDocId(seed: string): string {
	const input = String(seed || `${Date.now()}_${Math.random()}`);
	// FNV-1a dual 32-bit hash -> 8 chars base36 uppercase
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	for (let i = 0; i < input.length; i++) {
		const c = input.charCodeAt(i);
		h1 ^= c;
		h1 = Math.imul(h1, 0x01000193);
		h2 ^= c + i;
		h2 = Math.imul(h2, 0x85ebca6b);
	}
	const part1 = (h1 >>> 0).toString(36).toUpperCase().padStart(4, '0').slice(-4);
	const part2 = (h2 >>> 0).toString(36).toUpperCase().padStart(4, '0').slice(-4);
	return `WA-${part1}${part2}`;
}

/**
 * Detecta duplicados semánticos (ej. mismo colega reenviando la misma propiedad con texto ligeramente distinto en otro grupo).
 */
export function isSemanticDuplicate(
	candidate: SemanticDuplicateCandidate,
	existingDocs: ExistingWaDocForDedup[],
	windowDays = 30
): ExistingWaDocForDedup | null {
	const candPhone = normalizePhone10(candidate.agentPhone);
	if (candPhone.length < 10) return null;

	const candColonia = normalizeSemanticText(candidate.colonia);
	const candTitle = normalizeSemanticText(candidate.title);
	const candPrice = Number(candidate.price || 0);
	const candTs = Number(candidate.timestampMs || Date.now());
	const maxWindowMs = windowDays * MS_PER_DAY;

	for (const doc of existingDocs) {
		const docPhone = normalizePhone10(doc.agentPhone);
		if (docPhone !== candPhone) continue;

		const docTs = Number(doc.waPublishedAtMs || doc.capturedAtMs || doc.created_at || 0);
		if (docTs > 0 && candTs > 0 && Math.abs(candTs - docTs) > maxWindowMs) {
			continue;
		}

		const docColonia = normalizeSemanticText(doc.colonia);
		const docTitle = normalizeSemanticText(doc.title);
		const docPrice = Number(doc.price || 0);

		const priceClose =
			candPrice > 0 &&
			docPrice > 0 &&
			Math.abs(candPrice - docPrice) / Math.max(candPrice, docPrice) <= 0.05;

		if (candColonia && docColonia && (candColonia === docColonia || candColonia.includes(docColonia) || docColonia.includes(candColonia))) {
			if (priceClose || (candPrice === 0 && docPrice === 0)) {
				return doc;
			}
		}

		if (candTitle && docTitle && candTitle === docTitle && (priceClose || candPrice === 0 || docPrice === 0)) {
			return doc;
		}
	}

	return null;
}

/**
 * Limpieza de respaldo para remover menciones de inmobiliarias externas en título/descripción marca blanca.
 */
export function stripAgencyBrands(text: string): string {
	const raw = String(text || '');
	if (!raw) return '';
	return raw
		.replace(
			/\b(match\s*home|century\s*21|re\/?max|kw\b|keller\s*williams|coldwell\s*banker|jg\s*capital|casa\s*real|northstone\s*properties|alfa\s*inmobiliaria|quality\s*inmobiliaria)\b/gi,
			''
		)
		.replace(/\s{2,}/g, ' ')
		.trim();
}
