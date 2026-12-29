import { env } from '$env/dynamic/private';
import {
	buildZernioConversionPayload,
	type MetaCapiEventName
} from '$lib/server/metaCapiCore';
import type { CiaTemplateSpec } from '$lib/server/ciaWhatsAppCore';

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

export interface ZernioTemplateItem {
	name: string;
	status: string;
	category?: string;
	language?: string;
}

export interface ZernioTemplatesResult {
	ok: boolean;
	status: number;
	templates: ZernioTemplateItem[];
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

/**
 * Consulta el Dataset ID de Meta CAPI actualmente almacenado en Zernio para la cuenta WhatsApp
 * (`GET /v1/whatsapp/dataset?accountId=...`). No crea ni modifica recursos en Meta.
 */
export async function getZernioWhatsAppDataset(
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
		const res = await fetchImpl(
			`${cfg.baseUrl}/whatsapp/dataset?accountId=${encodeURIComponent(cfg.accountId)}`,
			{
				method: 'GET',
				headers: {
					Authorization: `Bearer ${cfg.apiKey}`
				},
				signal: AbortSignal.timeout(8_000)
			}
		);

		let data: Record<string, any> = {};
		try {
			data = (await res.json()) as Record<string, any>;
		} catch {
			data = {};
		}

		const rawId =
			data?.datasetId ??
			data?.metaCapiDatasetId ??
			data?.dataset?.id ??
			data?.data?.datasetId ??
			null;
		const datasetId = rawId ? String(rawId).trim() || undefined : undefined;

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
				error: `Zernio Dataset GET (${res.status}): ${errorMsg}`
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
			error: err instanceof Error ? err.message : 'Network error reading dataset'
		};
	}
}

/**
 * Lista en vivo las plantillas de WhatsApp de la cuenta conectada en Zernio
 * (`GET /v1/whatsapp/templates?accountId=...`).
 */
export async function listZernioWhatsAppTemplates(
	fetchImpl: typeof fetch = fetch
): Promise<ZernioTemplatesResult> {
	const cfg = getZernioConfig();
	if (!cfg.apiKey || !cfg.accountId) {
		return {
			ok: false,
			status: 503,
			templates: [],
			raw: {},
			error: 'Missing Zernio API credentials'
		};
	}

	try {
		const res = await fetchImpl(
			`${cfg.baseUrl}/whatsapp/templates?accountId=${encodeURIComponent(cfg.accountId)}`,
			{
				method: 'GET',
				headers: {
					Authorization: `Bearer ${cfg.apiKey}`
				},
				signal: AbortSignal.timeout(8_000)
			}
		);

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
				templates: [],
				raw: data,
				error: `Zernio Templates (${res.status}): ${errorMsg}`
			};
		}

		const rawList = Array.isArray(data?.templates)
			? data.templates
			: Array.isArray(data?.data)
				? data.data
				: Array.isArray(data)
					? data
					: [];

		const templates: ZernioTemplateItem[] = rawList
			.filter((item: any) => item && typeof item === 'object' && item.name)
			.map((item: any) => ({
				name: String(item.name).trim(),
				status: String(item.status || 'UNKNOWN').trim().toUpperCase(),
				category: item.category ? String(item.category).trim().toUpperCase() : undefined,
				language:
					typeof item.language === 'string'
						? item.language.trim()
						: item.language?.code
							? String(item.language.code).trim()
							: undefined
			}));

		return {
			ok: true,
			status: res.status,
			templates,
			raw: data
		};
	} catch (err) {
		return {
			ok: false,
			status: 0,
			templates: [],
			raw: {},
			error: err instanceof Error ? err.message : 'Network error reading templates'
		};
	}
}

export interface ZernioCreateTemplateResult {
	ok: boolean;
	status: number;
	name: string;
	templateStatus?: string;
	raw: Record<string, any>;
	error?: string;
}

/**
 * Crea y envía a aprobación de Meta una plantilla oficial de WhatsApp en Zernio
 * (`POST /v1/whatsapp/templates`).
 */
export async function createZernioWhatsAppTemplate(
	spec: CiaTemplateSpec,
	fetchImpl: typeof fetch = fetch
): Promise<ZernioCreateTemplateResult> {
	const cfg = getZernioConfig();
	if (!cfg.apiKey || !cfg.accountId) {
		return {
			ok: false,
			status: 503,
			name: spec.name,
			raw: {},
			error: 'Missing Zernio API credentials'
		};
	}

	try {
		const res = await fetchImpl(`${cfg.baseUrl}/whatsapp/templates`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${cfg.apiKey}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({
				accountId: cfg.accountId,
				name: spec.name,
				category: spec.category,
				language: spec.language,
				components: spec.components
			}),
			signal: AbortSignal.timeout(12_000)
		});

		let data: Record<string, any> = {};
		try {
			data = (await res.json()) as Record<string, any>;
		} catch {
			data = {};
		}

		const templateStatus =
			String(data?.status || data?.template?.status || data?.data?.status || '')
				.trim()
				.toUpperCase() || undefined;

		if (!res.ok) {
			const errorMsg =
				data?.error?.message ||
				data?.message ||
				(typeof data?.error === 'string' ? data.error : res.statusText);
			return {
				ok: false,
				status: res.status,
				name: spec.name,
				templateStatus,
				raw: data,
				error: `Zernio Template Create (${res.status}): ${errorMsg}`
			};
		}

		return {
			ok: true,
			status: res.status,
			name: spec.name,
			templateStatus: templateStatus || 'PENDING',
			raw: data
		};
	} catch (err) {
		return {
			ok: false,
			status: 0,
			name: spec.name,
			raw: {},
			error: err instanceof Error ? err.message : 'Network error creating template'
		};
	}
}
