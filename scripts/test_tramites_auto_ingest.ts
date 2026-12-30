import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
	buildGmailTramiteQueries,
	buildIdempotentIngestJobId,
	classifyTramiteMatchDecision,
	decodeGmailBase64Url,
	extractGmailParts,
	extractSenderEmail,
	isLikelyEmailSignatureImage,
	isSupportedTramiteAttachment,
	resolveIntervinienteMatch,
	sanitizeStagingFilename
} from '../src/lib/tramites/tramitesAutoIngestUtils';
import type { TramiteExpediente } from '../src/lib/tramites/tramiteTypes';

let passed = 0;

function test(name: string, fn: () => void) {
	fn();
	passed += 1;
	console.log(`PASS ${passed}: ${name}`);
}

const sampleTramite = {
	id: 'exp-herrera-caro',
	folderName: 'Herrera - Caro',
	tipoOperacion: 'compraventa',
	modalidadCredito: 'contado',
	estadoTramite: 'Integración',
	fechaApertura: '2026-12-01',
	intervinientes: [
		{
			id: 'int_1',
			rol: 'notaria',
			nombre: 'Notaría 4 Lic. Gómez',
			telefono: '614-123-4567',
			phoneLast10: '6141234567',
			email: 'tramites@notaria4.mx'
		},
		{
			id: 'int_2',
			rol: 'comprador',
			nombre: 'Carlos Herrera',
			telefono: '+52 614 999 8888',
			phoneLast10: '6149998888',
			email: 'carlos@correo.com',
			contactId: 'cnt_carlos'
		}
	],
	inmueble: {
		calle: 'Francisco Villa',
		numeroEscritura: '215',
		numeroOficial: '215',
		colonia: 'Centro',
		codigoPostal: '31000',
		ciudad: 'Chihuahua',
		estado: 'Chihuahua',
		claveCatastral: '123',
		folioReal: '456',
		superficieTerrenoM2: 120,
		superficieConstruccionM2: 100,
		antecedentePropiedad: {
			tipoActo: 'Compraventa',
			numeroEscritura: '1',
			volumen: '1',
			fecha: '2020-01-01',
			notario: 'N',
			numeroNotaria: 1,
			distrito: 'Morelos',
			rppInscripcion: '1',
			rppFolio: '1',
			rppLibro: '1',
			rppSeccion: '1',
			rppFecha: '2020-01-01'
		}
	},
	partes: {
		vendedora: {
			nombre: 'María Caro',
			telefono: '614-555-0001',
			email: 'maria@caro.mx'
		},
		compradorTitular: {
			nombre: 'Carlos Herrera',
			telefono: '6149998888',
			email: 'carlos@correo.com'
		}
	},
	financiero: {
		precioPactado: 1500000,
		apartadoEfectivo: 0,
		fechaApartado: '2026-12-01',
		saldoRestante: 1500000,
		montoNetoInfonavit: 0,
		gapRecursosPropios: 1500000,
		comisionInmobiliariaPactada: 20000
	},
	documentos: []
} satisfies TramiteExpediente;

test('isSupportedTramiteAttachment accepts PDF/JPG/PNG/WEBP and rejects audio/video/gif/stickers/vcf', () => {
	assert.equal(isSupportedTramiteAttachment('application/pdf', 'escritura.pdf'), true);
	assert.equal(isSupportedTramiteAttachment('image/jpeg', 'ine.jpg'), true);
	assert.equal(isSupportedTramiteAttachment('image/png', 'recibo.PNG'), true);
	assert.equal(isSupportedTramiteAttachment('image/webp', 'foto.webp'), true);
	assert.equal(isSupportedTramiteAttachment('application/octet-stream', 'predial.PDF'), true);

	assert.equal(isSupportedTramiteAttachment('audio/ogg', 'nota.ogg', 'audio'), false);
	assert.equal(isSupportedTramiteAttachment('video/mp4', 'recorrido.mp4', 'video'), false);
	assert.equal(isSupportedTramiteAttachment('image/webp', 'sticker.webp', 'sticker'), false);
	assert.equal(isSupportedTramiteAttachment('image/gif', 'anim.gif'), false);
	assert.equal(isSupportedTramiteAttachment('text/vcard', 'contacto.vcf'), false);
});

test('isLikelyEmailSignatureImage filters inline logos/gifs while preserving PDFs and real photos', () => {
	assert.equal(
		isLikelyEmailSignatureImage({
			mimeType: 'image/png',
			fileName: 'image001.png',
			sizeBytes: 8_000,
			isInline: true
		}),
		true
	);
	assert.equal(
		isLikelyEmailSignatureImage({
			mimeType: 'image/png',
			fileName: 'firma.png',
			sizeBytes: 18_000,
			isInline: false
		}),
		true
	);
	assert.equal(
		isLikelyEmailSignatureImage({
			mimeType: 'image/gif',
			fileName: 'pixel.gif',
			sizeBytes: 42
		}),
		true
	);
	assert.equal(
		isLikelyEmailSignatureImage({
			mimeType: 'application/pdf',
			fileName: 'logo.pdf',
			sizeBytes: 5_000,
			isInline: true
		}),
		false
	);
	assert.equal(
		isLikelyEmailSignatureImage({
			mimeType: 'image/jpeg',
			fileName: 'INE_frente.jpg',
			sizeBytes: 450_000,
			isInline: false
		}),
		false
	);
});

test('resolveIntervinienteMatch resolves intervinientes[] first and falls back to partes', () => {
	assert.deepEqual(
		resolveIntervinienteMatch(sampleTramite, { phoneLast10: '5216141234567' }),
		{ nombre: 'Notaría 4 Lic. Gómez', rol: 'notaria' }
	);
	assert.deepEqual(
		resolveIntervinienteMatch(sampleTramite, { email: 'TRAMITES@NOTARIA4.MX' }),
		{ nombre: 'Notaría 4 Lic. Gómez', rol: 'notaria' }
	);
	assert.deepEqual(
		resolveIntervinienteMatch(sampleTramite, { contactId: 'cnt_carlos' }),
		{ nombre: 'Carlos Herrera', rol: 'comprador' }
	);
	assert.deepEqual(
		resolveIntervinienteMatch(sampleTramite, { email: 'maria@caro.mx' }),
		{ nombre: 'María Caro', rol: 'vendedor' }
	);
	assert.equal(resolveIntervinienteMatch(sampleTramite, { email: 'ajeno@otro.com' }), null);
});

test('classifyTramiteMatchDecision distinguishes none / single / ambiguous', () => {
	assert.deepEqual(classifyTramiteMatchDecision([]), { action: 'none' });
	assert.deepEqual(classifyTramiteMatchDecision(['exp-1', 'exp-1']), {
		action: 'single',
		tramiteId: 'exp-1'
	});
	assert.deepEqual(classifyTramiteMatchDecision(['exp-1', 'exp-2', 'exp-1']), {
		action: 'ambiguous',
		candidateTramiteIds: ['exp-1', 'exp-2']
	});
});

test('buildGmailTramiteQueries deduplicates, filters invalid emails, and chunks at 25', () => {
	assert.deepEqual(buildGmailTramiteQueries([]), []);
	assert.deepEqual(buildGmailTramiteQueries(['sin-arroba', '  ']), []);

	const qSingle = buildGmailTramiteQueries([
		'Notaria@Mail.com',
		'notaria@mail.com',
		'broker@mail.com'
	]);
	assert.equal(qSingle.length, 1);
	assert.equal(
		qSingle[0],
		'from:(notaria@mail.com OR broker@mail.com) newer_than:14d -label:ATAIR/Procesado'
	);

	const many = Array.from({ length: 27 }, (_, i) => `u${i}@dominio.mx`);
	const qChunked = buildGmailTramiteQueries(many, 25);
	assert.equal(qChunked.length, 2);
	assert.ok(qChunked[0].includes('u0@dominio.mx'));
	assert.ok(qChunked[0].includes('u24@dominio.mx'));
	assert.ok(!qChunked[0].includes('u25@dominio.mx'));
	assert.ok(qChunked[1].includes('u25@dominio.mx'));
	assert.ok(qChunked[1].includes('u26@dominio.mx'));
});

test('extractSenderEmail handles display name and bare addresses', () => {
	assert.equal(
		extractSenderEmail('"Lic. Juan Pérez" <Juan.Perez@Notaria4.MX>'),
		'juan.perez@notaria4.mx'
	);
	assert.equal(extractSenderEmail('tramites@infonavit.org.mx'), 'tramites@infonavit.org.mx');
	assert.equal(extractSenderEmail('invalid header'), '');
});

test('decodeGmailBase64Url & extractGmailParts decode nested MIME and attachments', () => {
	const text = 'Adjunto predial actualizado 2026.';
	const b64url = Buffer.from(text, 'utf8')
		.toString('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');
	assert.equal(decodeGmailBase64Url(b64url).toString('utf8'), text);

	const extracted = extractGmailParts({
		mimeType: 'multipart/mixed',
		parts: [
			{
				mimeType: 'multipart/alternative',
				parts: [
					{
						mimeType: 'text/plain',
						body: { data: b64url }
					}
				]
			},
			{
				mimeType: 'application/pdf',
				filename: 'predial_2026.pdf',
				headers: [{ name: 'Content-Disposition', value: 'attachment; filename="predial_2026.pdf"' }],
				body: { attachmentId: 'ATT_123', size: 102400 }
			},
			{
				mimeType: 'image/png',
				filename: 'image001.png',
				headers: [
					{ name: 'Content-Disposition', value: 'inline' },
					{ name: 'Content-ID', value: '<logo@firma>' }
				],
				body: { attachmentId: 'ATT_SIG', size: 4000 }
			}
		]
	});

	assert.equal(extracted.plainText, text);
	assert.equal(extracted.attachments.length, 2);
	assert.equal(extracted.attachments[0].attachmentId, 'ATT_123');
	assert.equal(extracted.attachments[0].isInline, false);
	assert.equal(extracted.attachments[1].isInline, true);
});

test('sanitizeStagingFilename and buildIdempotentIngestJobId produce safe deterministic IDs', () => {
	assert.equal(sanitizeStagingFilename('Cédula Catastral (2026) / 1.pdf'), 'Cedula_Catastral_2026_1.pdf');
	assert.equal(sanitizeStagingFilename('...', 'pdf'), 'archivo.pdf');
	assert.equal(buildIdempotentIngestJobId('wa_media', 'wamid.HBgL+123==', 0), 'wa_media_wamid_HBgL_123_0');
	assert.equal(buildIdempotentIngestJobId('gmail_txt', '193a8f10bc'), 'gmail_txt_193a8f10bc');
});

test('Static regressions: inbound order, Eva suppression, tramites_staging isolation, split:false & maxDuration', () => {
	const root = path.resolve(process.cwd());
	const inboundSrc = fs.readFileSync(
		path.join(root, 'src/routes/api/whatsapp/inbound/+server.ts'),
		'utf8'
	);
	const postIdx = inboundSrc.indexOf('export const POST:');
	const echoIdx = inboundSrc.indexOf('if (event.isEcho)', postIdx);
	const tramiteLookupIdx = inboundSrc.indexOf('findActiveTramitesByIdentifiers', postIdx);
	const autoCreateIdx = inboundSrc.indexOf('shouldAutoCreateContact', postIdx);
	assert.ok(postIdx > 0 && echoIdx > postIdx && tramiteLookupIdx > echoIdx && autoCreateIdx > tramiteLookupIdx, 'Inbound order must be: isEcho -> findActiveTramitesByIdentifiers -> shouldAutoCreateContact');
	assert.ok(inboundSrc.includes('if (!suppressEvaForTramite)'), 'appendEvaDebounceAdmin must be gated by !suppressEvaForTramite');
	assert.ok(inboundSrc.includes('Boolean(n8nUrl) && !suppressEvaForTramite'), 'n8nRequired must suppress Eva for active trámites');
	assert.ok(inboundSrc.includes('waitUntil('), 'WhatsApp media ingest must use waitUntil');
	assert.ok(!inboundSrc.includes("wa_media/") || inboundSrc.includes('stageBytesForTramiteIngest'), 'Must use dedicated tramites_staging helper');

	const coreSrc = fs.readFileSync(
		path.join(root, 'src/lib/server/tramitesIngestCore.ts'),
		'utf8'
	);
	assert.ok(coreSrc.includes('tramites_staging/'), 'Core must use dedicated tramites_staging/ prefix');
	assert.ok(!coreSrc.includes('wa_media/'), 'Core must NEVER touch wa_media/');

	const workerSrc = fs.readFileSync(
		path.join(root, 'src/routes/api/tramites/ingest/worker/+server.ts'),
		'utf8'
	);
	assert.ok(workerSrc.includes('maxDuration: 60'), 'worker must export maxDuration: 60');

	const gmailSrc = fs.readFileSync(
		path.join(root, 'src/routes/api/tramites/gmail-poll/+server.ts'),
		'utf8'
	);
	assert.ok(gmailSrc.includes('maxDuration: 60'), 'gmail-poll must export maxDuration: 60');

	const svelteCfg = fs.readFileSync(path.join(root, 'svelte.config.js'), 'utf8');
	assert.ok(svelteCfg.includes('split: false'), 'svelte.config.js must preserve split: false');

	const workflowSrc = fs.readFileSync(
		path.join(root, '.github/workflows/tramites-crons.yml'),
		'utf8'
	);
	assert.ok(workflowSrc.includes("*/15 * * * *"), 'Workflow must schedule every 15 minutes');
	assert.ok(workflowSrc.includes('/api/tramites/gmail-poll'), 'Workflow must hit /api/tramites/gmail-poll');
});

console.log(`\nALL ${passed} AUTO-INGEST TESTS PASSED!`);
