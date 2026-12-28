import { env } from '$env/dynamic/private';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import {
	extractZernioMessageId,
	formatPhoneForZernio,
	type WaSendOrigin
} from '$lib/server/waSendCore';

const DEFAULT_ZERNIO_BASE_URL = 'https://zernio.com/api/v1';

export interface SendZernioMessageParams {
	to: string;
	type: 'text' | 'template';
	text?: string;
	templateName?: string;
	languageCode?: string;
	components?: any[];
	conversationId?: string | null;
	contactId?: string | null;
	origin?: WaSendOrigin;
	actorId?: string;
	fetchImpl?: typeof fetch;
}

export interface SendZernioMessageResult {
	wamid?: string;
	conversationId?: string;
	to: string;
	provider: 'zernio';
	raw: Record<string, any>;
}

/**
 * Proveedor único de salida WhatsApp (Zernio API v1).
 * - Si `origin === 'eva'` y existe `contactId`, pre-escribe `evaSendingAtMs` ANTES del fetch
 *   para blindar el race condition contra el webhook de ecos (`smb_message_echoes` / `message.sent`).
 * - Registra el `wamid` saliente en `wa_outbound_ledger/{wamid}` y actualiza `lastContact`.
 */
export async function sendZernioMessage(
	params: SendZernioMessageParams
): Promise<SendZernioMessageResult> {
	const apiKey = env.ZERNIO_API_KEY?.trim();
	const accountId = env.ZERNIO_ACCOUNT_ID?.trim();
	if (!apiKey || !accountId) {
		throw new Error('Missing Zernio API credentials (ZERNIO_API_KEY or ZERNIO_ACCOUNT_ID)');
	}

	const to = formatPhoneForZernio(params.to);
	if (to.length < 10) {
		throw new Error(`Número telefónico inválido para Zernio (${params.to})`);
	}

	const origin: WaSendOrigin = params.origin ?? 'crm_manual';
	const admin = getFirebaseAdmin();
	const nowBeforeSendMs = Date.now();

	// 1. Pre-escribir evaSendingAtMs ANTES del fetch para evitar auto-silencio por eco rápido
	if (origin === 'eva' && params.contactId && admin) {
		await admin.db
			.collection('contacts')
			.doc(params.contactId)
			.set({ evaSendingAtMs: nowBeforeSendMs }, { merge: true });
	}

	const baseUrl = (env.ZERNIO_API_BASE_URL?.trim() || DEFAULT_ZERNIO_BASE_URL).replace(/\/+$/, '');
	const customEndpoint = env.ZERNIO_MESSAGES_ENDPOINT?.trim();
	const isConversationReply = params.type !== 'template' && Boolean(params.conversationId) && !customEndpoint;
	const endpoint =
		customEndpoint ||
		(params.conversationId
			? `${baseUrl}/inbox/conversations/${encodeURIComponent(params.conversationId)}/messages`
			: `${baseUrl}/inbox/messages`);

	let payload: Record<string, any>;

	if (params.type === 'template') {
		if (!params.templateName?.trim()) {
			throw new Error('Missing templateName for WhatsApp template message');
		}
		payload = {
			accountId,
			platform: 'whatsapp',
			to,
			...(params.conversationId ? { conversationId: params.conversationId } : {}),
			type: 'template',
			template: {
				name: params.templateName.trim(),
				language: { code: params.languageCode || 'es_MX' },
				...(Array.isArray(params.components) && params.components.length > 0
					? { components: params.components }
					: {})
			}
		};
	} else {
		const cleanText = String(params.text || '').trim();
		if (!cleanText) {
			throw new Error('Missing text body for WhatsApp text message');
		}
		payload = isConversationReply
			? {
					accountId,
					message: cleanText
				}
			: {
					accountId,
					platform: 'whatsapp',
					to,
					...(params.conversationId ? { conversationId: params.conversationId } : {}),
					type: 'text',
					text: { body: cleanText },
					message: cleanText
				};
	}

	const fetchFn = params.fetchImpl ?? fetch;
	const response = await fetchFn(endpoint, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${apiKey}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify(payload),
		signal: AbortSignal.timeout(12_000)
	});

	let data: Record<string, any> = {};
	try {
		data = (await response.json()) as Record<string, any>;
	} catch {
		data = {};
	}

	if (!response.ok) {
		const msg =
			data?.error?.message ||
			data?.message ||
			(typeof data?.error === 'string' ? data.error : response.statusText);
		throw new Error(`Zernio API Error (${response.status}): ${msg}`);
	}

	const wamid = extractZernioMessageId(data);
	const resolvedConversationId =
		String(
			data?.conversationId ||
				data?.conversation?.id ||
				data?.data?.conversationId ||
				params.conversationId ||
				''
		).trim() || undefined;
	const sentAtMs = Date.now();

	// 2. Persistir wa_outbound_ledger/{wamid} y actualizar timestamps del contacto
	if (admin) {
		const writes: Promise<unknown>[] = [];

		if (wamid) {
			writes.push(
				admin.db
					.collection('wa_outbound_ledger')
					.doc(wamid)
					.set(
						{
							wamid,
							contactId: params.contactId ?? null,
							to,
							origin,
							actorId: params.actorId ?? origin,
							type: params.type,
							templateName: params.templateName ?? null,
							conversationId: resolvedConversationId ?? null,
							createdAtMs: sentAtMs
						},
						{ merge: true }
					)
			);
		}

		if (params.contactId) {
			const contactPatch: Record<string, unknown> = {
				lastContact: sentAtMs
			};
			if (resolvedConversationId) {
				contactPatch.waConversationId = resolvedConversationId;
			}
			if (origin === 'eva') {
				contactPatch.evaLastSentAtMs = sentAtMs;
			}
			writes.push(
				admin.db
					.collection('contacts')
					.doc(params.contactId)
					.set(contactPatch, { merge: true })
			);
		}

		if (writes.length > 0) {
			await Promise.allSettled(writes);
		}
	}

	return {
		wamid,
		conversationId: resolvedConversationId,
		to,
		provider: 'zernio',
		raw: data
	};
}

/**
 * Wrapper compatible para envío de plantillas vía Zernio.
 */
export async function sendTemplateMessage(
	to: string,
	templateName: string,
	languageCode: string = 'es_MX',
	components: any[] = [],
	meta?: {
		contactId?: string | null;
		conversationId?: string | null;
		origin?: WaSendOrigin;
		actorId?: string;
	}
) {
	return sendZernioMessage({
		to,
		type: 'template',
		templateName,
		languageCode,
		components,
		contactId: meta?.contactId,
		conversationId: meta?.conversationId,
		origin: meta?.origin ?? 'crm_welcome',
		actorId: meta?.actorId
	});
}

/**
 * Wrapper compatible para envío de texto libre dentro de ventana 24h/72h vía Zernio.
 */
export async function sendTextMessage(
	to: string,
	text: string,
	meta?: {
		contactId?: string | null;
		conversationId?: string | null;
		origin?: WaSendOrigin;
		actorId?: string;
	}
) {
	return sendZernioMessage({
		to,
		type: 'text',
		text,
		contactId: meta?.contactId,
		conversationId: meta?.conversationId,
		origin: meta?.origin ?? 'crm_manual',
		actorId: meta?.actorId
	});
}
