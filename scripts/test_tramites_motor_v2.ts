import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
	crearCatalogoMaestroInicial,
	PASOS_BASE
} from '../src/lib/tramites/catalogoBaseTramites';
import {
	CONFIG_DEFAULT_VENTA,
	evaluarRequisitosTramite,
	evaluarVigenciaDocumento,
	inferirConfiguracionDesdeExpediente,
	materializarPasosRutaCritica,
	sanitizeDriveFolderName,
	syncPartesYIndices
} from '../src/lib/tramites/motorRequisitos';
import type { TramiteExpediente } from '../src/lib/tramites/tramiteTypes';

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed++;
	console.log(`PASS: ${name}`);
}

const ROOT = process.cwd();
const espinozaRaw = JSON.parse(
	fs.readFileSync(path.join(ROOT, 'static/tramites/Espinoza - Muñoz/expediente.json'), 'utf8')
) as TramiteExpediente;
const herreraRaw = JSON.parse(
	fs.readFileSync(path.join(ROOT, 'static/tramites/Herrera-Caro/expediente.json'), 'utf8')
) as TramiteExpediente;

test('1. sanitizeDriveFolderName limpia diagonales y caracteres inválidos', () => {
	assert.equal(sanitizeDriveFolderName('Herrera/Caro'), 'Herrera - Caro');
	assert.equal(sanitizeDriveFolderName('  A\\B:C*?  '), 'A - BC');
	assert.equal(herreraRaw.folderName, 'Herrera - Caro');
});

test('2. PASOS_BASE tiene órdenes únicos y versión maestra 3', () => {
	const orders = PASOS_BASE.map((p) => p.orden);
	const uniqueOrders = new Set(orders);
	assert.equal(orders.length, uniqueOrders.size, 'No debe haber orden duplicado en PASOS_BASE');
	const maestra = crearCatalogoMaestroInicial();
	assert.equal(maestra.version, 3);
});

test('3. evaluarRequisitosTramite consume configMaestra en vivo (doc custom)', () => {
	const maestra = crearCatalogoMaestroInicial();
	maestra.documentos.push({
		id: 'DOC_CUSTOM_PRUEBA_LIVE',
		titulo: 'Constancia Personalizada de Prueba',
		descripcion: 'Doc dinámico de prueba',
		obligatorioPara: 'Validación conexión configMaestra',
		dependencia: 'Notaría',
		parte: 'inmueble',
		costoEstimado: 0,
		pagadoPor: 'vendedor',
		obligatorio: true,
		aplicaA: ['bancario'],
		condicion: 'siempre',
		activo: true,
		creadoEn: Date.now()
	});

	const ev = evaluarRequisitosTramite(CONFIG_DEFAULT_VENTA, null, maestra);
	assert.ok(
		ev.requisitos.some((r) => r.id === 'DOC_CUSTOM_PRUEBA_LIVE'),
		'Debe aparecer el documento personalizado de configMaestra'
	);
});

test('4. inferirConfiguracionDesdeExpediente hace merge profundo en Espinoza - Muñoz', () => {
	const cfg = inferirConfiguracionDesdeExpediente(espinozaRaw);
	assert.equal(cfg.comprador.regimenConyugal, 'separacion_bienes');
	assert.equal(cfg.tipoOperacion, 'compraventa');
	assert.equal(cfg.formaPago, 'infonavit_conyugal');
	assert.equal(cfg.sucesionEnJuzgado, false);
	assert.equal(cfg.requiereApeoDeslinde, false);
	assert.equal(cfg.esGestoriaHonorarioFijo, false);
});

test('5. Compatibilidad legacy: DATO_* en Espinoza-Muñoz y alias DOC_* en Herrera-Caro', () => {
	const maestra = crearCatalogoMaestroInicial();
	const cfgEsp = inferirConfiguracionDesdeExpediente(espinozaRaw);
	const evEsp = evaluarRequisitosTramite(cfgEsp, espinozaRaw, maestra);
	const curpDato = evEsp.requisitos.find((r) => r.campoClave === 'compradorCurp');
	assert.ok(curpDato?.valorActual && curpDato.valorActual.length === 18, 'Debe leer DATO_COMP_CURP');

	const cfgHer = inferirConfiguracionDesdeExpediente(herreraRaw);
	const evHer = evaluarRequisitosTramite(cfgHer, herreraRaw, maestra);
	const sucDoc = evHer.requisitos.find((r) => r.id === 'DOC_VEND_SUCESION_ADJUDICACION');
	assert.ok(sucDoc?.completado, 'Debe resolver alias DOC_VEND_ACTA_SUCESION');
});

test('6. Ramas Herrera-Caro generan documentos, pasos y alertas esperadas', () => {
	const maestra = crearCatalogoMaestroInicial();
	const cfg = {
		...CONFIG_DEFAULT_VENTA,
		formaPago: 'bancario' as const,
		origenInmueble: 'herencia_sucesion' as const,
		sucesionEnJuzgado: true,
		requiereApeoDeslinde: true,
		esGestoriaHonorarioFijo: true
	};
	const ev = evaluarRequisitosTramite(cfg, null, maestra);
	const ids = new Set(ev.requisitos.map((r) => r.id));
	assert.ok(ids.has('DOC_INM_PLANO_CATASTRAL'));
	assert.ok(ids.has('DOC_INM_APEO_DESLINDE'));
	assert.ok(ids.has('DOC_VEND_EXPEDIENTE_JUZGADO'));
	assert.ok(ids.has('DOC_INM_CONTRATO_GESTORIA'));
	assert.ok(ids.has('DOC_INM_CEDULA_CATASTRAL'));

	const stepIds = new Set(ev.pasos.map((p) => p.id));
	assert.ok(stepIds.has('PASO_JUZGADO_REMISION'));
	assert.ok(stepIds.has('PASO_APEO_INGRESO'));
	assert.ok(stepIds.has('PASO_APEO_PERITO_COLINDANTES'));
	assert.ok(stepIds.has('PASO_APEO_RPP_RECTIFICADA'));

	const alertIds = new Set(ev.alertas.map((a) => a.id));
	assert.ok(alertIds.has('ALERTA_APEO_DESLINDE'));
	assert.ok(alertIds.has('ALERTA_SUCESION_JUZGADO'));
	assert.ok(alertIds.has('ALERTA_GESTORIA_HONORARIO_FIJO'));
});

test('7. syncPartesYIndices construye SSOT e índices escalares sin duplicados', () => {
	const expConTercero: TramiteExpediente = {
		...herreraRaw,
		intervinientes: [
			{
				id: 'inv_notaria_2',
				rol: 'notaria',
				nombre: 'Lic. Berenice Peña',
				telefono: '614 131 9264',
				email: 'Berenice@Notaria2.MX',
				contactId: 'contact_not2',
				esPrincipal: false
			}
		]
	};
	const synced = syncPartesYIndices(expConTercero);
	assert.equal(synced.estadoGeneral, 'activo');
	assert.ok(synced.intervinientesPhones?.includes('6141319264'));
	assert.ok(synced.intervinientesEmails?.includes('berenice@notaria2.mx'));
	assert.ok(synced.intervinientesContactIds?.includes('contact_not2'));
	assert.ok(synced.intervinientes?.some((i) => i.rol === 'comprador' && i.esPrincipal));
	assert.ok(synced.intervinientes?.some((i) => i.rol === 'vendedor' && i.esPrincipal));
	assert.equal(
		synced.intervinientesPhones?.length,
		new Set(synced.intervinientesPhones).size,
		'Sin teléfonos duplicados'
	);
});

test('8. evaluarVigenciaDocumento distingue vencido, por_vencer, vigente y sin_fecha', () => {
	const today = '2026-12-29';
	assert.equal(
		evaluarVigenciaDocumento({ vigenciaMaxDias: 90 }, { estado: 'cotejado_admin', actualizadoEn: '2020-01-01' }, today),
		'sin_fecha',
		'Nunca debe usar actualizadoEn para calcular vigencia'
	);
	assert.equal(
		evaluarVigenciaDocumento({ vigenciaMaxDias: 90 }, { estado: 'cotejado_admin', fechaEmisionDocumento: '2026-07-01' }, today),
		'vencido'
	);
	assert.equal(
		evaluarVigenciaDocumento({ vigenciaMaxDias: 90 }, { estado: 'cotejado_admin', fechaEmisionDocumento: '2026-10-05' }, today),
		'por_vencer'
	);
	assert.equal(
		evaluarVigenciaDocumento({ vigenciaMaxDias: 90 }, { estado: 'cotejado_admin', fechaEmisionDocumento: '2026-12-01' }, today),
		'vigente'
	);
	assert.equal(
		evaluarVigenciaDocumento({ requiereAnioEnCurso: true }, { estado: 'cotejado_admin', fechaEmisionDocumento: '2025-02-01' }, today),
		'vencido'
	);
});

test('9. materializarPasosRutaCritica rompe ciclos en dependsOn sin colgarse', () => {
	const maestra = crearCatalogoMaestroInicial();
	maestra.pasos = [
		{
			id: 'A',
			orden: 1,
			titulo: 'Paso A',
			descripcion: '',
			responsable: 'Match Home',
			duracionEstimadaDias: 3,
			aplicaA: ['bancario'],
			condicion: 'siempre',
			dependsOn: ['B'],
			activo: true,
			creadoEn: 1
		},
		{
			id: 'B',
			orden: 2,
			titulo: 'Paso B',
			descripcion: '',
			responsable: 'Match Home',
			duracionEstimadaDias: 4,
			aplicaA: ['bancario'],
			condicion: 'siempre',
			dependsOn: ['A'],
			activo: true,
			creadoEn: 1
		}
	];
	const pasos = materializarPasosRutaCritica(CONFIG_DEFAULT_VENTA, maestra, [], '2026-12-29');
	assert.equal(pasos.length, 2);
	assert.ok(pasos[0].fechaEstimada && pasos[1].fechaEstimada);
});

console.log(`\n${passed}/${passed} tests PASS (TASK-002 Motor Paramétrico V2)`);
