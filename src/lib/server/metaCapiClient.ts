import { env } from '$env/dynamic/private';
import {
	buildZernioConversionPayload,
	type MetaCapiEventName
} from '$lib/server/metaCapiCore';

const DEFAULT_ZERNIO_BASE_URL = 'https://zernio.com/api/v1';

export interface ZernioConversionResult {
	ok: boolean;
	status: number;
	eventsReceived: number;
	eventsFailed: number;
	raw: Record<string, any>;
	error?: string;
}

export interface ZernioDatasetResult {
	ok: boolean;
	status: number;
	datasetId?: string;
	raw: Record<string, any>;
	error?: string;
}

function getZernioConfig() {
	const apiKey = env.ZERNIO_API_KEY?.trim() || '';
	const accountId = env.ZERNIO_ACCOUNT_ID?.trim() || '';
	const baseUrl = (env.ZERNIO_API_BASE_URL?.trim() || DEFAULT_ZERNIO_BASE_URL).replace(/\/+$/, '');
	const pageId = env.META_PAGE_ID?.trim() || '';
	return { apiKey, accountId, baseUrl, pageId };
}

/**
 * Envía un evento de conversión Business Messaging (`LeadSubmitted` o `QualifiedLead`)
 * a Meta Conversions API a través de Zernio (`POST /v1/whatsapp/conversions`).
 */
export async function sendZernioWhatsAppConversion(params: {
	eventName: MetaCapiEventName;
	eventId: string;
	conversationId?: string | null;
	phone?: string | null;
	value?: number;
	currency?: string;
	fetchImpl?: typeof fetch;
}): Promise<ZernioConversionResult> {
	const cfg = getZernioConfig();
	if (!cfg.apiKey || !cfg.accountId) {
		return {
			ok: false,
			status: 503,
			eventsReceived: 0,
			eventsFailed: 0,
			raw: {},
			error: 'Missing Zernio API credentials'
		};
	}

	const payload = buildZernioConversionPayload({
		accountId: cfg.accountId,
		eventName: params.eventName,
		eventId: params.eventId,
		conversationId: params.conversationId,
		phone: params.phone,
		pageId: cfg.pageId || null,
		value: params.value,
		currency: params.currency
	});

	const fetchFn = params.fetchImpl ?? fetch;
	try {
		const res = await fetchFn(`${cfg.baseUrl}/whatsapp/conversions`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${cfg.apiKey}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(8_000)
		});

		let data: Record<string, any> = {};
		try {
			data = (await res.json()) as Record<string, any>;
		} catch {
			data = {};
		}

		if (!res.ok) {
			const errorMsg =
				data?.error?.message ||
				data?.message ||
				(typeof data?.error === 'string' ? data.error : res.statusText);
			return {
				ok: false,
				status: res.status,
				eventsReceived: Number(data?.eventsReceived || 0),
				eventsFailed: Number(data?.eventsFailed || 1),
				raw: data,
				error: `Zernio CAPI (${res.status}): ${errorMsg}`
			};
		}

		return {
			ok: true,
			status: res.status,
			eventsReceived: Number(data?.eventsReceived ?? 1),
			eventsFailed: Number(data?.eventsFailed ?? 0),
			raw: data
		};
	} catch (err) {
		return {
			ok: false,
			status: 0,
			eventsReceived: 0,
			eventsFailed: 1,
			raw: {},
			error: err instanceof Error ? err.message : 'Network error sending CAPI conversion'
		};
	}
}

/**
 * Provisiona (o recupera) el Dataset ID de Meta CAPI vinculado a la cuenta WhatsApp en Zernio
 * (`POST /v1/whatsapp/dataset`).
 */
export async function provisionZernioWhatsAppDataset(
	fetchImpl: typeof fetch = fetch
): Promise<ZernioDatasetResult> {
	const cfg = getZernioConfig();
	if (!cfg.apiKey || !cfg.accountId) {
		return {
			ok: false,
			status: 503,
			raw: {},
			error: 'Missing Zernio API credentials'
		};
	}

	try {
		const res = await fetchImpl(`${cfg.baseUrl}/whatsapp/dataset`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${cfg.apiKey}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({ accountId: cfg.accountId }),
			signal: AbortSignal.timeout(10_000)
		});

		let data: Record<string, any> = {};
		try {
			data = (await res.json()) as Record<string, any>;
		} catch {
			data = {};
		}

		const datasetId =
			String(
				data?.datasetId ||
					data?.metaCapiDatasetId ||
					data?.dataset?.id ||
					data?.data?.datasetId ||
					''
			).trim() || undefined;

		if (!res.ok) {
			const errorMsg =
				data?.error?.message ||
				data?.message ||
				(typeof data?.error === 'string' ? data.error : res.statusText);
			return {
				ok: false,
				status: res.status,
				datasetId,
				raw: data,
				error: `Zernio Dataset (${res.status}): ${errorMsg}`
			};
		}

		return {
			ok: true,
			status: res.status,
			datasetId,
			raw: data
		};
	} catch (err) {
		return {
			ok: false,
			status: 0,
			raw: {},
			error: err instanceof Error ? err.message : 'Network error provisioning dataset'
		};
	}
}
