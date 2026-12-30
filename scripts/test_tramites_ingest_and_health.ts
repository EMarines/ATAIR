import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
	buildImmutableTramiteFilename,
	convertImageBytesToLetterPdf,
	LETTER_HEIGHT_PT,
	LETTER_WIDTH_PT
} from '../src/lib/tramites/pdfImageConverter';
import {
	detectOAuthInvalidGrant,
	isValidDriveResumableLocation,
	mergeIaExtractionSafe,
	parseGeminiExtractionJson
} from '../src/lib/tramites/tramitesIngestUtils';
import type { TramiteExpediente } from '../src/lib/tramites/tramiteTypes';
import { PDFDocument } from 'pdf-lib';

// Valid 1x1 transparent PNG
const ONE_BY_ONE_PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
	'base64'
);

const ROOT = path.resolve(process.cwd());
let passed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
	await fn();
	passed += 1;
	console.log(`PASS [${passed}] ${name}`);
}

function makeDummyTramite(overrides?: Partial<TramiteExpediente>): TramiteExpediente {
	return {
		id: 'TRAM-TEST-1',
		folderName: 'Herrera - Caro',
		tipoOperacion: 'Compraventa',
		modalidadCredito: 'Contado',
		estadoTramite: 'Activo',
		fechaApertura: '2026-12-01',
		datosCapturados: {
			compradorCurp: 'EXISTINGCURP0123456'
		},
		controlChecklist: {
			DOC_COTEJADO: {
				estado: 'cotejado_admin',
				validadoPor: 'Enrique'
			},
			DOC_VALIDADO: {
				estado: 'validado_sistema',
				validadoPor: 'Sistema'
			}
		},
		inmueble: {
			calle: 'Calle 1',
			numeroEscritura: '100',
			numeroOficial: '215',
			colonia: 'Francisco Villa',
			codigoPostal: '31136',
			ciudad: 'Chihuahua',
			estado: 'Chihuahua',
			claveCatastral: '',
			folioReal: '',
			superficieTerrenoM2: 120,
			superficieConstruccionM2: 150,
			antecedentePropiedad: {
				tipoActo: 'Compraventa',
				numeroEscritura: '100',
				volumen: '1',
				fecha: '2020-01-01',
				notario: 'Notario',
				numeroNotaria: 1,
				distrito: 'Morelos',
				rppInscripcion: '1',
				rppFolio: '1',
				rppLibro: '1',
				rppSeccion: 'Primera',
				rppFecha: '2020-01-02'
			}
		},
		partes: {
			vendedora: { nombre: 'Vendedor Prueba' },
			compradorTitular: { nombre: 'Comprador Prueba' }
		},
		financiero: {
			precioPactado: 1000000,
			apartadoEfectivo: 50000,
			fechaApartado: '2026-12-01',
			saldoRestante: 950000,
			montoNetoInfonavit: 0,
			gapRecursosPropios: 0,
			comisionInmobiliariaPactada: 20000
		},
		documentos: [],
		...overrides
	};
}

async function run() {
	await test('convertImageBytesToLetterPdf creates valid US Letter PDF (standard + ineMode200)', async () => {
		const stdPdf = await convertImageBytesToLetterPdf(ONE_BY_ONE_PNG, 'image/png', {
			ineMode200: false
		});
		const inePdf = await convertImageBytesToLetterPdf(ONE_BY_ONE_PNG, 'image/png', {
			ineMode200: true
		});
		assert.equal(Buffer.from(stdPdf.subarray(0, 5)).toString('ascii'), '%PDF-');
		assert.equal(Buffer.from(inePdf.subarray(0, 5)).toString('ascii'), '%PDF-');

		const parsedStd = await PDFDocument.load(stdPdf);
		const parsedIne = await PDFDocument.load(inePdf);
		const pStd = parsedStd.getPage(0);
		const pIne = parsedIne.getPage(0);
		assert.equal(pStd.getWidth(), LETTER_WIDTH_PT);
		assert.equal(pStd.getHeight(), LETTER_HEIGHT_PT);
		assert.equal(pIne.getWidth(), LETTER_WIDTH_PT);
		assert.equal(pIne.getHeight(), LETTER_HEIGHT_PT);
	});

	await test('buildImmutableTramiteFilename normalizes accents, spaces, and missing reqId', () => {
		const out = buildImmutableTramiteFilename(
			undefined,
			'Identificación Oficial (Frente y Vuelta).jpeg',
			'2026-12-29'
		);
		assert.equal(
			out,
			'2026-12-29_DOC_AUTO_Identificacion_Oficial_Frente_y_Vuelta.pdf'
		);
		const withReq = buildImmutableTramiteFilename('DOC_INE_COMP', 'foto 1.png', '2026-12-29');
		assert.equal(withReq, '2026-12-29_DOC_INE_COMP_foto_1.pdf');
	});

	await test('isValidDriveResumableLocation enforces https + *.googleapis.com', () => {
		assert.equal(
			isValidDriveResumableLocation(
				'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc'
			),
			true
		);
		assert.equal(
			isValidDriveResumableLocation('http://www.googleapis.com/upload/drive/v3/files'),
			false
		);
		assert.equal(
			isValidDriveResumableLocation('https://googleapis.com/upload/drive/v3/files'),
			false
		);
		assert.equal(
			isValidDriveResumableLocation('https://evil-googleapis.com/upload/drive/v3/files'),
			false
		);
		assert.equal(isValidDriveResumableLocation('not-a-url'), false);
	});

	await test('parseGeminiExtractionJson strips fences, clamps confidence, handles invalid JSON', () => {
		const okRaw =
			'```json\n{"matchedRequisitoId":"DOC_INE","confidence":1.4,"fechaEmisionDocumento":"2026-11-10","fechaVencimiento":"bad-date","resumen":"INE vigente","alertasCalidad":["Un poco oscura"],"datosExtraidos":{"compradorCurp":"ABC123","vendedorRfc":"  ","nulo":null}}\n```';
		const parsed = parseGeminiExtractionJson(okRaw);
		assert.equal(parsed.matchedRequisitoId, 'DOC_INE');
		assert.equal(parsed.confidence, 1);
		assert.equal(parsed.fechaEmisionDocumento, '2026-11-10');
		assert.equal(parsed.fechaVencimiento, undefined);
		assert.deepEqual(parsed.datosExtraidos, { compradorCurp: 'ABC123' });
		assert.deepEqual(parsed.alertasCalidad, ['Un poco oscura']);

		const bad = parseGeminiExtractionJson('respuesta no json {{{');
		assert.equal(bad.matchedRequisitoId, null);
		assert.equal(bad.confidence, 0);
	});

	await test('mergeIaExtractionSafe sets detectado_ia and NEVER overwrites validated docs or data', () => {
		const tramite = makeDummyTramite();
		const extraction = {
			matchedRequisitoId: 'DOC_NUEVO',
			confidence: 0.92,
			resumen: 'Constancia SAT detectada',
			alertasCalidad: [],
			datosExtraidos: {
				compradorCurp: 'SHOULD_NOT_OVERWRITE',
				compradorRfc: 'XAXX010101000'
			}
		};

		const res1 = mergeIaExtractionSafe(
			tramite,
			extraction,
			{
				driveFileId: 'drv1',
				driveWebViewLink: 'https://drive.google.com/file/d/drv1/view',
				driveFileName: '2026-12-29_DOC_NUEVO_csf.pdf'
			},
			undefined,
			'2026-12-29'
		);
		assert.equal(res1.checklistEntry?.estado, 'detectado_ia');
		assert.deepEqual(res1.proposedDatos, { compradorRfc: 'XAXX010101000' });
		assert.equal(res1.proposedDatos.compradorCurp, undefined);
		assert.equal(res1.vaultDocs.length, 1);

		const res2 = mergeIaExtractionSafe(
			tramite,
			{ ...extraction, matchedRequisitoId: 'DOC_COTEJADO' },
			{
				driveFileId: 'drv2',
				driveWebViewLink: 'https://drive.google.com/file/d/drv2/view',
				driveFileName: '2026-12-29_DOC_COTEJADO.pdf'
			},
			undefined,
			'2026-12-29'
		);
		assert.equal(res2.checklistEntry?.estado, 'cotejado_admin');

		const res3 = mergeIaExtractionSafe(
			tramite,
			{ ...extraction, matchedRequisitoId: 'DOC_VALIDADO' },
			{
				driveFileId: 'drv3',
				driveWebViewLink: 'https://drive.google.com/file/d/drv3/view',
				driveFileName: '2026-12-29_DOC_VALIDADO.pdf'
			},
			undefined,
			'2026-12-29'
		);
		assert.equal(res3.checklistEntry?.estado, 'validado_sistema');
	});

	await test('detectOAuthInvalidGrant detects 400/401 invalid_grant and ignores 500', () => {
		assert.equal(detectOAuthInvalidGrant(400, '{"error":"invalid_grant"}'), true);
		assert.equal(
			detectOAuthInvalidGrant(401, 'Token has been expired or revoked.'),
			true
		);
		assert.equal(detectOAuthInvalidGrant(500, '{"error":"invalid_grant"}'), false);
		assert.equal(detectOAuthInvalidGrant(400, '{"error":"invalid_request"}'), false);
	});

	await test('Architecture invariants: split:false, maxDuration:60, onlyPrimaryAdmin, Confirmar IA', () => {
		const svelteCfg = fs.readFileSync(path.join(ROOT, 'svelte.config.js'), 'utf8');
		assert.match(svelteCfg, /split\s*:\s*false/);
		assert.doesNotMatch(svelteCfg, /split\s*:\s*true/);

		const completeRoute = fs.readFileSync(
			path.join(ROOT, 'src/routes/api/tramites/ingest/complete/+server.ts'),
			'utf8'
		);
		assert.match(completeRoute, /export\s+const\s+config\s*=\s*\{\s*maxDuration\s*:\s*60\s*\}/);

		const pushoverSrc = fs.readFileSync(path.join(ROOT, 'src/lib/server/pushover.ts'), 'utf8');
		assert.match(pushoverSrc, /onlyPrimaryAdmin/);

		const checklistSrc = fs.readFileSync(
			path.join(ROOT, 'src/lib/components/tramites/ChecklistControlado.svelte'),
			'utf8'
		);
		assert.match(checklistSrc, /Confirmar IA/);
	});

	console.log(`\nALL ${passed}/${passed} TESTS PASSED`);
}

run().catch((err) => {
	console.error('TEST FAILED:', err);
	process.exit(1);
});
