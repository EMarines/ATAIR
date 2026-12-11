import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import type { RequestHandler } from './$types';

export const config = {
	maxDuration: 30
};

export const GET: RequestHandler = async () => {
	const targetUrl =
		env.N8N_WA_GROUPS_LIST_URL || 'https://n8n-atair.duckdns.org/webhook/atair-wa-groups-list';

	try {
		const res = await fetch(targetUrl, {
			method: 'GET',
			headers: { Accept: 'application/json' },
			signal: AbortSignal.timeout(20000)
		});

		const text = await res.text();
		let parsed: any = null;
		try {
			parsed = JSON.parse(text);
		} catch {
			parsed = null;
		}

		if (!res.ok) {
			return json(
				{
					success: false,
					error: parsed?.error || `n8n respondió HTTP ${res.status}`,
					groups: []
				},
				{ status: res.status }
			);
		}

		return json({
			success: Boolean(parsed?.success ?? true),
			total: Number(parsed?.total || parsed?.groups?.length || 0),
			groups: Array.isArray(parsed?.groups) ? parsed.groups : []
		});
	} catch (err: any) {
		console.error('❌ [API /api/wa-groups/list] Error:', err);
		return json(
			{
				success: false,
				error: err?.message || 'No se pudo consultar la lista de grupos en n8n/GOWA.',
				groups: []
			},
			{ status: 502 }
		);
	}
};
