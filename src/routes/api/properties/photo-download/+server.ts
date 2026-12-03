import type { RequestHandler } from './$types';

const ALLOWED_EXACT_HOSTS = new Set([
	'assets.easybroker.com',
	'firebasestorage.googleapis.com',
	'storage.googleapis.com',
	'lh3.googleusercontent.com',
	'res.cloudinary.com'
]);

function isAllowedImageHost(hostname: string): boolean {
	const host = hostname.toLowerCase();
	if (ALLOWED_EXACT_HOSTS.has(host)) return true;
	if (host.endsWith('.easybroker.com')) return true;
	if (host.endsWith('.googleapis.com')) return true;
	return false;
}

function sanitizeFilename(rawName: string | null): string {
	const cleaned = String(rawName || '')
		.trim()
		.replace(/[^a-zA-Z0-9._-]/g, '_')
		.replace(/^\.+/, '');
	if (!cleaned || cleaned.length > 120) {
		return 'foto-propiedad.jpg';
	}
	return cleaned;
}

export const GET: RequestHandler = async ({ url }) => {
	const rawUrl = url.searchParams.get('url');
	if (!rawUrl) {
		return new Response('Falta el parámetro url', { status: 400 });
	}

	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return new Response('URL inválida', { status: 400 });
	}

	if (parsed.protocol !== 'https:' || !isAllowedImageHost(parsed.hostname)) {
		return new Response('Origen de imagen no permitido', { status: 403 });
	}

	try {
		const upstream = await fetch(parsed.toString(), {
			signal: AbortSignal.timeout(10000)
		});

		if (!upstream.ok) {
			return new Response(`Error descargando imagen (${upstream.status})`, { status: 502 });
		}

		const contentType = upstream.headers.get('content-type') || '';
		if (!contentType.toLowerCase().startsWith('image/')) {
			return new Response('El recurso remoto no es una imagen válida', { status: 415 });
		}

		const buffer = await upstream.arrayBuffer();
		const filename = sanitizeFilename(url.searchParams.get('filename'));

		return new Response(buffer, {
			status: 200,
			headers: {
				'Content-Type': contentType,
				'Content-Disposition': `attachment; filename="${filename}"`,
				'Cache-Control': 'private, max-age=300'
			}
		});
	} catch (err: any) {
		return new Response(err?.message || 'Error al obtener la imagen', { status: 504 });
	}
};
