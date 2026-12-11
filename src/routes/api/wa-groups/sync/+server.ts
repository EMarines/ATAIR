import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import type { RequestHandler } from './$types';

export const config = {
	maxDuration: 60
};

export const POST: RequestHandler = async ({ request }) => {
	const targetUrl =
		env.N8N_WA_GROUPS_SYNC_URL || 'https://n8n-atair.duckdns.org/webhook/atair-wa-groups-sync';

	try {
		const body = await request.json().catch(() => ({}));
		const payload = {
			lookbackDays: body?.lookbackDays,
			groupJids: Array.isArray(body?.groupJids) ? body.groupJids : undefined,
			dryRun: Boolean(body?.dryRun),
			forceBackfill: Boolean(body?.forceBackfill),
			ingestUrl: body?.ingestUrl || undefined
		};

		const res = await fetch(targetUrl, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json'
			},
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(55000)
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
					error: parsed?.error || parsed?.message || `n8n respondió HTTP ${res.status}`
				},
				{ status: res.status }
			);
		}

		return json(parsed || { success: true });
	} catch (err: any) {
		console.error('❌ [API /api/wa-groups/sync] Error:', err);
		return json(
			{
				success: false,
				error: err?.message || 'Error ejecutando la sincronización de grupos WA en n8n.'
			},
			{ status: 502 }
		);
	}
};
