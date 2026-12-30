/**
 * Utilidades puras para ingesta automática Fase B (WhatsApp Zernio + Gmail cron 15 min).
 * Cero imports de `$app/*` o `$env/*` para pruebas unitarias directas en Node (`tsx`).
 */
import type { RolInterviniente, TramiteExpediente } from './tramiteTypes';

export interface ExtractedGmailAttachment {
	filename: string;
	mimeType: string;
	attachmentId: string;
	sizeBytes: number;
	isInline: boolean;
}

export interface GmailMimeHeader {
	name?: string;
	value?: string;
}

export interface GmailMimePart {
	partId?: string;
	mimeType?: string;
	filename?: string;
	headers?: GmailMimeHeader[];
	body?: {
		attachmentId?: string;
		size?: number;
		data?: string;
	};
	parts?: GmailMimePart[];
}

export interface ExtractedGmailContent {
	plainText: string;
	attachments: ExtractedGmailAttachment[];
}

export type TramiteMatchDecision =
	| { action: 'none' }
	| { action: 'single'; tramiteId: string }
	| { action: 'ambiguous'; candidateTramiteIds: string[] };

const SUPPORTED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const SUPPORTED_IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];
const SIGNATURE_NAME_RE = /^(image\d+|logo|firma|signature|icon|banner)\./i;

function normalizeLast10(raw?: string | null): string {
	const digits = String(raw || '').replace(/\D/g, '');
	if (digits.length >= 10) return digits.slice(-10);
	return digits;
}

export function isSupportedTramiteAttachment(
	mimeType?: string,
	fileName?: string,
	kind?: string
): boolean {
	const mime = String(mimeType || '')
		.split(';')[0]
		.trim()
		.toLowerCase();
	const name = String(fileName || '').trim().toLowerCase();
	const kindLower = String(kind || '').trim().toLowerCase();

	if (kindLower === 'audio' || kindLower === 'video' || kindLower === 'sticker') {
		return false;
	}
	if (
		mime === 'image/gif' ||
		mime.startsWith('audio/') ||
		mime.startsWith('video/') ||
		mime === 'text/vcard' ||
		mime === 'text/x-vcard' ||
		name.endsWith('.gif') ||
		name.endsWith('.vcf') ||
		name.endsWith('.webp.sticker')
	) {
		return false;
	}

	if (mime === 'application/pdf' || name.endsWith('.pdf')) {
		return true;
	}
	if (SUPPORTED_IMAGE_MIMES.has(mime)) {
		return true;
	}
	if (SUPPORTED_IMAGE_EXTS.some((ext) => name.endsWith(ext))) {
		return true;
	}
	return false;
}

export function isLikelyEmailSignatureImage(params: {
	mimeType?: string;
	fileName?: string;
	sizeBytes?: number;
	isInline?: boolean;
}): boolean {
	const mime = String(params.mimeType || '')
		.split(';')[0]
		.trim()
		.toLowerCase();
	const name = String(params.fileName || '').trim();
	const size = typeof params.sizeBytes === 'number' && Number.isFinite(params.sizeBytes)
		? params.sizeBytes
		: 0;

	if (mime === 'application/pdf' || name.toLowerCase().endsWith('.pdf')) {
		return false;
	}
	if (mime === 'image/gif' || name.toLowerCase().endsWith('.gif')) {
		return true;
	}
	if (params.isInline && size > 0 && size < 15 * 1024) {
		return true;
	}
	if (SIGNATURE_NAME_RE.test(name) && size > 0 && size < 25 * 1024) {
		return true;
	}
	return false;
}

export function resolveIntervinienteMatch(
	tramite: TramiteExpediente,
	keys: { phoneLast10?: string; email?: string; contactId?: string }
): { nombre: string; rol: RolInterviniente } | null {
	const targetPhone = normalizeLast10(keys.phoneLast10);
	const targetEmail = String(keys.email || '').trim().toLowerCase();
	const targetContactId = String(keys.contactId || '').trim();

	if (Array.isArray(tramite.intervinientes)) {
		for (const inter of tramite.intervinientes) {
			if (!inter) continue;
			const interPhone = normalizeLast10(inter.phoneLast10 || inter.telefono);
			const interEmail = String(inter.email || '').trim().toLowerCase();
			const interContactId = String(inter.contactId || '').trim();

			const matchContact = Boolean(targetContactId && interContactId && interContactId === targetContactId);
			const matchPhone = Boolean(targetPhone && interPhone && interPhone === targetPhone);
			const matchEmail = Boolean(targetEmail && interEmail && interEmail === targetEmail);

			if (matchContact || matchPhone || matchEmail) {
				return {
					nombre: inter.nombre || targetEmail || targetPhone || 'Interviniente',
					rol: inter.rol || 'otro'
				};
			}
		}
	}

	const fallbackParts: Array<{ part?: TramiteExpediente['partes']['compradorTitular']; rol: RolInterviniente }> = [
		{ part: tramite.partes?.compradorTitular, rol: 'comprador' },
		{ part: tramite.partes?.compradoraConyuge, rol: 'conyuge' },
		{ part: tramite.partes?.vendedora, rol: 'vendedor' }
	];

	for (const { part, rol } of fallbackParts) {
		if (!part) continue;
		const pPhone = normalizeLast10(part.telefono);
		const pEmail = String(part.email || '').trim().toLowerCase();
		const pContactId = String(part.contactId || '').trim();

		if (
			(targetContactId && pContactId && pContactId === targetContactId) ||
			(targetPhone && pPhone && pPhone === targetPhone) ||
			(targetEmail && pEmail && pEmail === targetEmail)
		) {
			return {
				nombre: part.nombre || targetEmail || targetPhone || rol,
				rol
			};
		}
	}

	return null;
}

export function classifyTramiteMatchDecision(matchedTramiteIds: string[]): TramiteMatchDecision {
	const unique = Array.from(
		new Set(matchedTramiteIds.map((id) => String(id || '').trim()).filter(Boolean))
	);
	if (unique.length === 0) return { action: 'none' };
	if (unique.length === 1) return { action: 'single', tramiteId: unique[0] };
	return { action: 'ambiguous', candidateTramiteIds: unique };
}

export function buildGmailTramiteQueries(emails: string[], maxEmailsPerQuery = 25): string[] {
	const chunkSize = Math.max(1, Math.floor(maxEmailsPerQuery));
	const unique = Array.from(
		new Set(
			emails
				.map((e) => String(e || '').trim().toLowerCase())
				.filter((e) => e.includes('@') && !/\s/.test(e))
		)
	);

	if (unique.length === 0) return [];

	const queries: string[] = [];
	for (let i = 0; i < unique.length; i += chunkSize) {
		const chunk = unique.slice(i, i + chunkSize);
		queries.push(`from:(${chunk.join(' OR ')}) newer_than:14d -label:ATAIR/Procesado`);
	}
	return queries;
}

export function extractSenderEmail(fromHeader: string): string {
	const raw = String(fromHeader || '').trim();
	if (!raw) return '';
	const angleMatch = raw.match(/<([^<>@\s]+@[^<>@\s]+)>/);
	if (angleMatch?.[1]) return angleMatch[1].trim().toLowerCase();
	const bareMatch = raw.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
	if (bareMatch?.[1]) return bareMatch[1].trim().toLowerCase();
	return '';
}

export function decodeGmailBase64Url(raw: string): Buffer {
	const clean = String(raw || '').replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
	if (!clean) return Buffer.alloc(0);
	const padLen = clean.length % 4 === 0 ? 0 : 4 - (clean.length % 4);
	return Buffer.from(clean + '='.repeat(padLen), 'base64');
}

function getHeaderValue(headers: GmailMimeHeader[] | undefined, name: string): string {
	if (!Array.isArray(headers)) return '';
	const target = name.toLowerCase();
	const found = headers.find((h) => String(h?.name || '').toLowerCase() === target);
	return String(found?.value || '').trim();
}

function stripHtmlSimple(html: string): string {
	return html
		.replace(/<style[\s\S]*?<\/style>/gi, ' ')
		.replace(/<script[\s\S]*?<\/script>/gi, ' ')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/(?:p|div|li|tr)>/gi, '\n')
		.replace(/<[^>]+>/g, ' ')
		.replace(/&nbsp;/gi, ' ')
		.replace(/&amp;/gi, '&')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"');
}

function normalizeEmailPlainText(raw: string): string {
	return raw
		.replace(/\r\n/g, '\n')
		.replace(/\r/g, '\n')
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim()
		.slice(0, 2000);
}

export function extractGmailParts(payload: GmailMimePart | undefined): ExtractedGmailContent {
	const plainChunks: string[] = [];
	const htmlChunks: string[] = [];
	const attachments: ExtractedGmailAttachment[] = [];

	function visit(part: GmailMimePart | undefined): void {
		if (!part) return;
		const mime = String(part.mimeType || '')
			.split(';')[0]
			.trim()
			.toLowerCase();
		const filename = String(part.filename || '').trim();
		const attachmentId = part.body?.attachmentId;
		const sizeBytes = typeof part.body?.size === 'number' ? part.body.size : 0;
		const disposition = getHeaderValue(part.headers, 'Content-Disposition').toLowerCase();
		const contentId = getHeaderValue(part.headers, 'Content-ID');
		const isInline = disposition.startsWith('inline') || (Boolean(contentId) && !disposition.startsWith('attachment'));

		if (attachmentId && (filename || mime === 'application/pdf' || mime.startsWith('image/'))) {
			attachments.push({
				filename: filename || `adjunto_${attachments.length + 1}${mime === 'application/pdf' ? '.pdf' : '.bin'}`,
				mimeType: mime || 'application/octet-stream',
				attachmentId,
				sizeBytes,
				isInline
			});
		} else if (!filename && part.body?.data) {
			if (mime === 'text/plain') {
				plainChunks.push(decodeGmailBase64Url(part.body.data).toString('utf8'));
			} else if (mime === 'text/html') {
				htmlChunks.push(stripHtmlSimple(decodeGmailBase64Url(part.body.data).toString('utf8')));
			}
		}

		if (Array.isArray(part.parts)) {
			for (const child of part.parts) {
				visit(child);
			}
		}
	}

	visit(payload);

	const combined = plainChunks.length > 0 ? plainChunks.join('\n\n') : htmlChunks.join('\n\n');
	return {
		plainText: normalizeEmailPlainText(combined),
		attachments
	};
}

export function sanitizeStagingFilename(rawName: string, fallbackExt = 'bin'): string {
	const trimmed = String(rawName || '').trim();
	const clean = trimmed
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-zA-Z0-9._-]+/g, '_')
		.replace(/_+/g, '_')
		.replace(/^_|_$/g, '')
		.slice(0, 96);
	if (clean && !/^[._-]+$/.test(clean)) {
		return clean;
	}
	const ext = String(fallbackExt || 'bin').replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'bin';
	return `archivo.${ext}`;
}

export function buildIdempotentIngestJobId(
	prefix: 'wa_txt' | 'wa_media' | 'gmail_txt' | 'gmail_att',
	messageId: string,
	index?: number
): string {
	const cleanMsg =
		String(messageId || 'unknown')
			.replace(/[^a-zA-Z0-9_-]/g, '_')
			.replace(/_+/g, '_')
			.replace(/^_|_$/g, '')
			.slice(0, 72) || 'unknown';
	if (typeof index === 'number' && Number.isFinite(index) && index >= 0) {
		return `${prefix}_${cleanMsg}_${Math.floor(index)}`;
	}
	return `${prefix}_${cleanMsg}`;
}
