import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { crearCatalogoMaestroInicial } from '../src/lib/tramites/catalogoBaseTramites';
import {
	CONFIG_DEFAULT_VENTA,
	inferirConfiguracionDesdeExpediente,
	materializarPasosRutaCritica
} from '../src/lib/tramites/motorRequisitos';
import {
	calcularHonorarioTramite,
	computeGanttLayout
} from '../src/lib/tramites/rutaCriticaUtils';
import type { PasoTramite, TramiteExpediente } from '../src/lib/tramites/tramiteTypes';

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed++;
	console.log(`PASS: ${name}`);
}

const ROOT = process.cwd();
const herreraRaw = JSON.parse(
	fs.readFileSync(path.join(ROOT, 'static/tramites/Herrera-Caro/expediente.json'), 'utf8')
) as TramiteExpediente;
const espinozaRaw = JSON.parse(
	fs.readFileSync(path.join(ROOT, 'static/tramites/Espinoza - Muñoz/expediente.json'), 'utf8')
) as TramiteExpediente;

test('1. computeGanttLayout calcula leftPct/widthPct válidos, horizonte >=14 y todayOffsetPct', () => {
	const pasos: PasoTramite[] = [
		{
			id: 'P1',
			orden: 1,
			titulo: 'Integración',
			descripcion: '',
			responsable: 'Match Home',
			duracionEstimadaDias: 3,
			estado: 'completado',
			fechaInicio: '2026-12-01',
			fechaEstimada: '2026-12-04'
		},
		{
			id: 'P2',
			orden: 2,
			titulo: 'Avalúo',
			descripcion: '',
			responsable: 'Perito',
			duracionEstimadaDias: 7,
			estado: 'en_curso',
			fechaInicio: '2026-12-04',
			fechaEstimada: '2026-12-11'
		}
	];
	const layout = computeGanttLayout(pasos, '2026-12-01', '2026-12-08');
	assert.ok(layout.totalDays >= 14, 'Horizonte mínimo 14 días');
	assert.equal(layout.bars.length, 2);
	for (const b of layout.bars) {
		assert.ok(b.leftPct >= 0 && b.leftPct <= 96);
		assert.ok(b.widthPct >= 4 && b.leftPct + b.widthPct <= 100.01);
	}
	assert.ok(layout.todayOffsetPct !== null && layout.todayOffsetPct > 0 && layout.todayOffsetPct < 100);
});

test('2. bottleneckPaso prioriza bloqueado sobre en_curso y pendiente', () => {
	const pasos: PasoTramite[] = [
		{ id: 'A', orden: 1, titulo: 'A', descripcion: '', responsable: 'X', duracionEstimadaDias: 2, estado: 'en_curso' },
		{ id: 'B', orden: 2, titulo: 'B', descripcion: '', responsable: 'Y', duracionEstimadaDias: 5, estado: 'bloqueado', motivoBloqueo: 'Juzgado cerrado' },
		{ id: 'C', orden: 3, titulo: 'C', descripcion: '', responsable: 'Z', duracionEstimadaDias: 3, estado: 'pendiente' }
	];
	const layout = computeGanttLayout(pasos, '2026-12-01', '2026-12-05');
	assert.equal(layout.bottleneckPaso?.id, 'B');
	assert.equal(layout.bars.find((b) => b.paso.id === 'B')?.isCriticalBottleneck, true);
});

test('3. Cambiar fechaBaseIso recorre proporcionalmente fechaInicio y fechaEstimada', () => {
	const maestra = crearCatalogoMaestroInicial();
	const r1 = materializarPasosRutaCritica(CONFIG_DEFAULT_VENTA, maestra, [], '2026-12-01');
	const r2 = materializarPasosRutaCritica(CONFIG_DEFAULT_VENTA, maestra, [], '2026-12-11');
	const p1a = r1.find((p) => p.id === 'PASO_CONTRATO_PROMESA')!;
	const p1b = r2.find((p) => p.id === 'PASO_CONTRATO_PROMESA')!;
	const diffDays = Math.round(
		(Date.parse(`${p1b.fechaInicio}T00:00:00Z`) - Date.parse(`${p1a.fechaInicio}T00:00:00Z`)) / 86400000
	);
	assert.equal(diffDays, 10, 'Debe recorrerse exactamente +10 días');
});

test('4. Preserva pasos personalizados, motivoBloqueo y fechaRevisionBloqueo al re-evaluar', () => {
	const maestra = crearCatalogoMaestroInicial();
	const existentes: PasoTramite[] = [
		{
			id: 'PASO_RECABAR_VENDEDOR',
			orden: 1,
			titulo: 'Recabar vendedor',
			descripcion: '',
			responsable: 'Match Home',
			duracionEstimadaDias: 3,
			estado: 'bloqueado',
			motivoBloqueo: 'Falta acta de divorcio',
			fechaRevisionBloqueo: '2027-01-10'
		},
		{
			id: 'PASO_CUSTOM_1',
			orden: 99,
			titulo: 'Cita extraordinaria Notaría 1',
			descripcion: '',
			responsable: 'Enrique',
			duracionEstimadaDias: 2,
			estado: 'pendiente',
			esPersonalizado: true
		}
	];
	const res = materializarPasosRutaCritica(CONFIG_DEFAULT_VENTA, maestra, existentes, '2026-12-29');
	const vend = res.find((p) => p.id === 'PASO_RECABAR_VENDEDOR')!;
	const custom = res.find((p) => p.id === 'PASO_CUSTOM_1')!;
	assert.equal(vend.estado, 'bloqueado');
	assert.equal(vend.motivoBloqueo, 'Falta acta de divorcio');
	assert.equal(vend.fechaRevisionBloqueo, '2027-01-10');
	assert.ok(custom && custom.esPersonalizado === true);
});

test('5. calcularHonorarioTramite distingue honorario fijo (Herrera-Caro) vs % (Espinoza-Muñoz)', () => {
	const cfgHer = inferirConfiguracionDesdeExpediente(herreraRaw);
	const hHer = calcularHonorarioTramite(herreraRaw.financiero, cfgHer);
	assert.equal(hHer.tipo, 'fijo');
	assert.equal(hHer.monto, 20000);

	const cfgEsp = inferirConfiguracionDesdeExpediente(espinozaRaw);
	const hEsp = calcularHonorarioTramite(espinozaRaw.financiero, cfgEsp);
	assert.equal(hEsp.tipo, 'porcentaje');
	assert.ok(hEsp.monto > 0 && hEsp.porcentaje === 4);
});

console.log(`\n${passed}/${passed} tests PASS (TASK-003 Ruta Crítica & Honorarios)`);
