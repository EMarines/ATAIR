import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { crearCatalogoMaestroInicial } from '../src/lib/tramites/catalogoBaseTramites';
import {
	generateBitacoraDocxBuffer,
	generateBitacoraPrintableHtml,
	generateInformativoHtml
} from '../src/lib/tramites/exportadoresTramite';
import {
	evaluarRequisitosTramite,
	inferirConfiguracionDesdeExpediente,
	syncPartesYIndices
} from '../src/lib/tramites/motorRequisitos';
import type { TramiteBitacoraEntry, TramiteExpediente } from '../src/lib/tramites/tramiteTypes';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
	await fn();
	passed++;
	console.log(`PASS: ${name}`);
}

const ROOT = process.cwd();
const espinozaRaw = JSON.parse(
	fs.readFileSync(path.join(ROOT, 'static/tramites/Espinoza - Muñoz/expediente.json'), 'utf8')
) as TramiteExpediente;

const expPrueba: TramiteExpediente = syncPartesYIndices({
	...espinozaRaw,
	financiero: {
		...espinozaRaw.financiero,
		comisionInmobiliariaPactada: 86000,
		tipoHonorario: 'fijo',
		honorarioFijo: 20000
	},
	partes: {
		...espinozaRaw.partes,
		vendedora: {
			...espinozaRaw.partes.vendedora,
			clabeBancaria: '012150001945062781'
		}
	},
	controlChecklist: {
		...(espinozaRaw.controlChecklist || {}),
		DOC_VEND_INE: {
			estado: 'cotejado_admin',
			observacion: 'NOTA_PRIVADA_CONTRAPARTE'
		}
	},
	pasos: [
		{
			id: 'PASO_RECABAR_VENDEDOR',
			orden: 1,
			titulo: 'Recabar vendedor',
			descripcion: '',
			responsable: 'Match Home',
			duracionEstimadaDias: 3,
			estado: 'bloqueado',
			motivoBloqueo: 'SECRETO_INTERNO_TEST'
		}
	]
});

const maestra = crearCatalogoMaestroInicial();
const evPrueba = evaluarRequisitosTramite(inferirConfiguracionDesdeExpediente(expPrueba), expPrueba, maestra);

const entries: TramiteBitacoraEntry[] = [
	{
		id: 'b1',
		tramiteId: expPrueba.id,
		canal: 'whatsapp',
		direccion: 'inbound',
		autorNombre: 'Lic. Berenice Peña',
		autorRol: 'notaria',
		texto: 'Recibimos el Número Oficial, revisamos hoy mismo.',
		timestampMs: 1767000000000,
		fechaIso: '2026-12-29T18:00:00.000Z',
		archivoNombre: 'Numero_Oficial.pdf'
	}
];

async function run() {
	await test('1. HTML informativo sanitiza datos privados para comprador, vendedor y tercero', () => {
		for (const audiencia of ['comprador', 'vendedor', 'tercero'] as const) {
			const html = generateInformativoHtml(expPrueba, evPrueba, audiencia, '2026-12-29');
			assert.ok(html.includes('@media print'), `${audiencia} debe incluir @media print`);
			assert.ok(!html.includes('012150001945062781'), `${audiencia} NO debe filtrar CLABE`);
			assert.ok(!html.includes('86000'), `${audiencia} NO debe filtrar comisión 86000`);
			assert.ok(!html.includes('20000'), `${audiencia} NO debe filtrar honorario fijo 20000`);
			assert.ok(!html.includes('SECRETO_INTERNO_TEST'), `${audiencia} NO debe filtrar motivoBloqueo`);
			assert.ok(!html.includes('NOTA_PRIVADA_CONTRAPARTE'), `${audiencia} NO debe filtrar observacion privada`);
		}
	});

	await test('2. HTML informativo y de bitácora escapan XSS (<script>)', () => {
		const xssExp: TramiteExpediente = {
			...expPrueba,
			folderName: '<script>alert(1)</script>'
		};
		const htmlInfo = generateInformativoHtml(xssExp, evPrueba, 'comprador', '2026-12-29');
		const htmlBit = generateBitacoraPrintableHtml(xssExp, evPrueba, entries, '2026-12-29');
		assert.ok(!htmlInfo.includes('<script>alert(1)</script>'));
		assert.ok(htmlInfo.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
		assert.ok(!htmlBit.includes('<script>alert(1)</script>'));
		assert.ok(htmlBit.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
	});

	await test('3. generateBitacoraPrintableHtml incluye @media print y eventos cronológicos', () => {
		const html = generateBitacoraPrintableHtml(expPrueba, evPrueba, entries, '2026-12-29');
		assert.ok(html.includes('@media print'));
		assert.ok(html.includes('Lic. Berenice Peña'));
		assert.ok(html.includes('Numero_Oficial.pdf'));
	});

	await test('4. generateBitacoraDocxBuffer genera DOCX válido (encabezado ZIP PK > 2000 bytes)', async () => {
		const buf = await generateBitacoraDocxBuffer(expPrueba, evPrueba, entries, '2026-12-29');
		assert.ok(buf.length > 2000, `DOCX muy pequeño: ${buf.length}`);
		assert.equal(buf[0], 0x50, 'Byte 0 debe ser P (ZIP)');
		assert.equal(buf[1], 0x4b, 'Byte 1 debe ser K (ZIP)');
	});

	console.log(`\n${passed}/${passed} tests PASS (TASK-004 Exportadores HTML/PDF/DOCX)`);
}

run();
