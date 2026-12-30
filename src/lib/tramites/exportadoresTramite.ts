import { LABELS_FASE_PASO, LABELS_ROL_INTERVINIENTE } from './catalogoBaseTramites';
import { calcularHonorarioTramite } from './rutaCriticaUtils';
import type {
	EstadoPasoTramite,
	RequisitoEvaluado,
	ResultadoEvaluacionMotor,
	TramiteBitacoraEntry,
	TramiteExpediente
} from './tramiteTypes';

export type AudienciaReporte = 'comprador' | 'vendedor' | 'tercero';

const SENSITIVE_FIELD_KEYS = new Set([
	'vendedorClabe',
	'clabeBancaria',
	'compradorCurp',
	'compradorRfc',
	'compradorNss',
	'compradorConyugeCurp',
	'compradorConyugeNss',
	'vendedorRfc',
	'compradorTelefono',
	'compradorEmail',
	'compradorConyugeTelefono',
	'compradorConyugeEmail',
	'vendedorTelefono',
	'vendedorEmail'
]);

const LABELS_AUDIENCIA: Record<AudienciaReporte, string> = {
	comprador: 'Parte Compradora / Arrendataria',
	vendedor: 'Parte Vendedora / Arrendadora',
	tercero: 'Notaría / Valuador / Tercero Autorizado'
};

export function escapeHtml(raw: unknown): string {
	return String(raw ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function publicPasoStatus(estado: EstadoPasoTramite): { label: string; cls: string } {
	switch (estado) {
		case 'completado':
			return { label: 'Completado', cls: 'ok' };
		case 'en_curso':
			return { label: 'En curso', cls: 'run' };
		case 'bloqueado':
			return { label: 'En gestión', cls: 'hold' };
		default:
			return { label: 'Pendiente', cls: 'wait' };
	}
}

export interface SanitizedClientSnapshot {
	audiencia: AudienciaReporte;
	audienciaLabel: string;
	fechaCorte: string;
	nombreExpediente: string;
	tipoOperacion: string;
	modalidad: string;
	ubicacionPublica: string;
	porcentajePasos: number;
	porcentajeRequisitosAudiencia: number;
	pasos: Array<{
		orden: number;
		titulo: string;
		fase: string;
		estadoLabel: string;
		estadoCls: string;
		fechaEstimada?: string;
	}>;
	requisitos: Array<{
		concepto: string;
		tipo: 'documento' | 'dato';
		parte: string;
		completado: boolean;
		estadoLabel: string;
	}>;
}

/**
 * Proyección estrictamente sanitizada para compartir externamente.
 * NUNCA expone comisiones, honorarios, CLABE, notas privadas, motivoBloqueo interno ni datos de la contraparte.
 */
export function buildSanitizedClientSnapshot(
	expediente: TramiteExpediente,
	evaluacion: ResultadoEvaluacionMotor,
	audiencia: AudienciaReporte,
	todayIso: string = new Date().toISOString().slice(0, 10)
): SanitizedClientSnapshot {
	const requisitosFiltrados: RequisitoEvaluado[] = evaluacion.requisitos.filter((r) => {
		if (r.noAplica) return false;
		if (r.campoClave === 'vendedorClabe' || r.id === 'DATO_VEND_CLABE') return false;
		if (audiencia === 'comprador') {
			return r.parte === 'comprador' || (r.parte === 'inmueble' && r.tipo === 'documento');
		}
		if (audiencia === 'vendedor') {
			return r.parte === 'vendedor' || r.parte === 'inmueble';
		}
		// Tercero: solo checklist documental sin datos sensibles de personas
		if (r.tipo !== 'documento') return false;
		if (r.campoClave && SENSITIVE_FIELD_KEYS.has(r.campoClave)) return false;
		return true;
	});

	const reqsPublicos = requisitosFiltrados.map((r) => ({
		concepto: r.concepto,
		tipo: r.tipo,
		parte:
			r.parte === 'comprador'
				? 'Parte Compradora'
				: r.parte === 'vendedor'
					? 'Parte Vendedora'
					: 'Inmueble',
		completado: r.completado,
		estadoLabel: r.completado
			? 'Recibido / Validado'
			: r.estadoSistema === 'en_revision' || r.estadoSistema === 'detectado_ia'
				? 'En revisión'
				: 'Pendiente'
	}));

	const doneReqs = reqsPublicos.filter((r) => r.completado).length;
	const pctReqs = reqsPublicos.length > 0 ? Math.round((doneReqs / reqsPublicos.length) * 100) : 0;

	const pasosPublicos = evaluacion.pasos.map((p) => {
		const st = publicPasoStatus(p.estado);
		return {
			orden: p.orden,
			titulo: p.titulo,
			fase: LABELS_FASE_PASO[p.fase || 'integracion'],
			estadoLabel: st.label,
			estadoCls: st.cls,
			fechaEstimada: p.fechaEstimada
		};
	});

	const colonia = expediente.inmueble?.colonia || '';
	const ciudad = expediente.inmueble?.ciudad || 'Chihuahua';
	const ubicacionPublica = [colonia, ciudad].filter(Boolean).join(', ');

	return {
		audiencia,
		audienciaLabel: LABELS_AUDIENCIA[audiencia],
		fechaCorte: todayIso,
		nombreExpediente: expediente.folderName || 'Expediente',
		tipoOperacion: expediente.tipoOperacion || 'Operación Inmobiliaria',
		modalidad: expediente.modalidadCredito || '',
		ubicacionPublica,
		porcentajePasos: evaluacion.resumen.porcentajePasos,
		porcentajeRequisitosAudiencia: pctReqs,
		pasos: pasosPublicos,
		requisitos: reqsPublicos
	};
}

export function generateInformativoHtml(
	expediente: TramiteExpediente,
	evaluacion: ResultadoEvaluacionMotor,
	audiencia: AudienciaReporte,
	todayIso: string = new Date().toISOString().slice(0, 10)
): string {
	const snap = buildSanitizedClientSnapshot(expediente, evaluacion, audiencia, todayIso);
	const pendientes = snap.requisitos.filter((r) => !r.completado);
	const listos = snap.requisitos.filter((r) => r.completado);

	const pasosHtml = snap.pasos
		.map(
			(p) => `
			<div class="step ${p.estadoCls}">
				<div class="step-num">#${p.orden}</div>
				<div class="step-info">
					<div class="step-title">${escapeHtml(p.titulo)}</div>
					<div class="step-sub">${escapeHtml(p.fase)}${p.fechaEstimada ? ` · Estimado: ${escapeHtml(p.fechaEstimada)}` : ''}</div>
				</div>
				<span class="pill ${p.estadoCls}">${escapeHtml(p.estadoLabel)}</span>
			</div>`
		)
		.join('');

	const renderReqList = (items: typeof snap.requisitos, emptyMsg: string) => {
		if (items.length === 0) return `<p class="empty">${escapeHtml(emptyMsg)}</p>`;
		return items
			.map(
				(r) => `
				<div class="req-row">
					<span class="req-icon">${r.completado ? '✓' : '○'}</span>
					<div class="req-txt">
						<strong>${escapeHtml(r.concepto)}</strong>
						<span>${escapeHtml(r.parte)} · ${r.tipo === 'documento' ? 'Documento' : 'Dato'}</span>
					</div>
					<span class="pill ${r.completado ? 'ok' : 'wait'}">${escapeHtml(r.estadoLabel)}</span>
				</div>`
			)
			.join('');
	};

	return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Reporte de Avance — ${escapeHtml(snap.nombreExpediente)}</title>
<style>
  :root { --bg:#f8fafc; --card:#fff; --ink:#0f172a; --muted:#64748b; --line:#e2e8f0; --accent:#0284c7; --ok:#059669; --wait:#d97706; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: Inter, system-ui, -apple-system, Segoe UI, sans-serif; background:var(--bg); color:var(--ink); line-height:1.45; padding:24px 14px 48px; }
  .wrap { max-width:860px; margin:0 auto; display:flex; flex-direction:column; gap:16px; }
  .hero { background:#0f172a; color:#f8fafc; border-radius:16px; padding:22px 24px; }
  .brand { font-size:11px; letter-spacing:.08em; text-transform:uppercase; color:#38bdf8; font-weight:700; margin-bottom:6px; }
  h1 { margin:0 0 6px; font-size:24px; }
  .hero p { margin:0; color:#cbd5e1; font-size:13.5px; }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:10px; margin-top:14px; }
  .kpi { background:rgba(255,255,255,.08); border:1px solid rgba(255,255,255,.14); border-radius:10px; padding:10px 12px; }
  .kpi small { display:block; font-size:11px; color:#94a3b8; text-transform:uppercase; }
  .kpi strong { font-size:20px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:18px 20px; }
  .card h2 { margin:0 0 12px; font-size:16px; }
  .bar { height:9px; background:#e2e8f0; border-radius:999px; overflow:hidden; margin-top:8px; }
  .bar > div { height:100%; background:linear-gradient(90deg,#0284c7,#10b981); }
  .step, .req-row { display:flex; align-items:center; gap:10px; padding:9px 0; border-bottom:1px solid var(--line); }
  .step:last-child, .req-row:last-child { border-bottom:none; }
  .step-num { width:34px; font-weight:700; font-size:12px; color:var(--accent); flex-shrink:0; }
  .step-info, .req-txt { flex:1; }
  .step-title { font-size:13.5px; font-weight:600; }
  .step-sub, .req-txt span { display:block; font-size:12px; color:var(--muted); }
  .req-txt strong { font-size:13px; }
  .req-icon { width:22px; text-align:center; font-weight:700; color:var(--ok); }
  .pill { font-size:11px; font-weight:700; padding:3px 9px; border-radius:999px; white-space:nowrap; }
  .pill.ok { background:#d1fae5; color:#065f46; }
  .pill.run { background:#e0f2fe; color:#075985; }
  .pill.hold { background:#fef3c7; color:#92400e; }
  .pill.wait { background:#f1f5f9; color:#475569; }
  .empty { color:var(--muted); font-size:13px; margin:0; }
  footer { text-align:center; font-size:12px; color:var(--muted); padding-top:8px; }
  @media print {
    body { background:#fff; padding:0; }
    .hero { background:#0f172a !important; -webkit-print-color-adjust:exact; print-color-adjust:exact; }
    .card { break-inside:avoid; }
  }
</style>
</head>
<body>
  <main class="wrap">
    <header class="hero">
      <div class="brand">Match Home · Reporte Informativo de Avance</div>
      <h1>${escapeHtml(snap.nombreExpediente)}</h1>
      <p>${escapeHtml(snap.tipoOperacion)}${snap.modalidad ? ` · ${escapeHtml(snap.modalidad)}` : ''}${snap.ubicacionPublica ? ` · ${escapeHtml(snap.ubicacionPublica)}` : ''}</p>
      <p style="margin-top:4px;font-size:12px;color:#94a3b8;">Preparado para: ${escapeHtml(snap.audienciaLabel)} · Corte: ${escapeHtml(snap.fechaCorte)}</p>
      <div class="kpis">
        <div class="kpi"><small>Avance de Ruta</small><strong>${snap.porcentajePasos}%</strong></div>
        <div class="kpi"><small>Requisitos Listos</small><strong>${snap.porcentajeRequisitosAudiencia}%</strong></div>
        <div class="kpi"><small>Pendientes</small><strong>${pendientes.length}</strong></div>
      </div>
      <div class="bar"><div style="width:${snap.porcentajePasos}%"></div></div>
    </header>

    <section class="card">
      <h2>Requisitos Pendientes (${pendientes.length})</h2>
      ${renderReqList(pendientes, 'No hay requisitos pendientes para esta sección.')}
    </section>

    <section class="card">
      <h2>Etapas del Trámite</h2>
      ${pasosHtml || '<p class="empty">Sin etapas registradas.</p>'}
    </section>

    <section class="card">
      <h2>Requisitos Recibidos / Validados (${listos.length})</h2>
      ${renderReqList(listos, 'Aún no hay requisitos completados.')}
    </section>

    <footer>
      Match Home Bienes Raíces Chihuahua · WhatsApp: 614 540 4003 · matchhomebr@gmail.com<br/>
      Documento informativo de seguimiento. No contiene datos confidenciales ni notas internas.
    </footer>
  </main>
</body>
</html>`;
}

export function generateBitacoraPrintableHtml(
	expediente: TramiteExpediente,
	evaluacion: ResultadoEvaluacionMotor,
	entries: TramiteBitacoraEntry[],
	todayIso: string = new Date().toISOString().slice(0, 10)
): string {
	const honorario = calcularHonorarioTramite(expediente.financiero, evaluacion.config);
	const invHtml = (expediente.intervinientes || [])
		.map(
			(i) =>
				`<tr><td>${escapeHtml(LABELS_ROL_INTERVINIENTE[i.rol] || i.rol)}</td><td>${escapeHtml(i.nombre)}</td><td>${escapeHtml(i.telefono || '—')}</td><td>${escapeHtml(i.email || '—')}</td></tr>`
		)
		.join('');

	const bitRows = [...entries]
		.sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0))
		.map(
			(e) =>
				`<tr><td>${escapeHtml((e.fechaIso || '').slice(0, 16).replace('T', ' '))}</td><td>${escapeHtml(e.canal.toUpperCase())}</td><td>${escapeHtml(e.autorNombre)}</td><td>${escapeHtml(e.texto)}${e.archivoNombre ? `<br/><small>Archivo: ${escapeHtml(e.archivoNombre)}</small>` : ''}</td></tr>`
		)
		.join('');

	return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8" />
<title>Bitácora — ${escapeHtml(expediente.folderName)}</title>
<style>
  body { font-family: Inter, system-ui, Segoe UI, sans-serif; color:#0f172a; margin:0; padding:24px; line-height:1.4; }
  h1 { margin:0 0 4px; font-size:22px; }
  .sub { color:#475569; font-size:13px; margin-bottom:18px; }
  h2 { font-size:15px; margin:18px 0 8px; border-bottom:2px solid #0f172a; padding-bottom:4px; }
  table { width:100%; border-collapse:collapse; font-size:12.5px; }
  th, td { border:1px solid #cbd5e1; padding:6px 8px; text-align:left; vertical-align:top; }
  th { background:#f1f5f9; }
  .summary { display:grid; grid-template-columns:repeat(4,1fr); gap:10px; margin:12px 0; }
  .box { border:1px solid #cbd5e1; border-radius:8px; padding:8px 10px; }
  .box small { display:block; color:#64748b; font-size:11px; text-transform:uppercase; }
  .box strong { font-size:16px; }
  @media print { body { padding:0; } h2 { break-after:avoid; } tr { break-inside:avoid; } }
</style>
</head>
<body>
  <h1>Bitácora de Expediente: ${escapeHtml(expediente.folderName)}</h1>
  <div class="sub">${escapeHtml(expediente.tipoOperacion)} · ${escapeHtml(expediente.modalidadCredito)} · ID: ${escapeHtml(expediente.id)} · Corte: ${escapeHtml(todayIso)}</div>

  <div class="summary">
    <div class="box"><small>Docs</small><strong>${evaluacion.resumen.docsCompletados}/${evaluacion.resumen.totalDocs} (${evaluacion.resumen.porcentajeDocs}%)</strong></div>
    <div class="box"><small>Datos</small><strong>${evaluacion.resumen.datosCompletados}/${evaluacion.resumen.totalDatos} (${evaluacion.resumen.porcentajeDatos}%)</strong></div>
    <div class="box"><small>Ruta Crítica</small><strong>${evaluacion.resumen.pasosCompletados}/${evaluacion.resumen.totalPasos} (${evaluacion.resumen.porcentajePasos}%)</strong></div>
    <div class="box"><small>${escapeHtml(honorario.tipo === 'fijo' ? 'Honorario Fijo' : 'Comisión')}</small><strong>$${honorario.monto.toLocaleString('es-MX')} MXN</strong></div>
  </div>

  <h2>Intervinientes</h2>
  <table>
    <thead><tr><th>Rol</th><th>Nombre</th><th>Teléfono</th><th>Correo</th></tr></thead>
    <tbody>${invHtml || '<tr><td colspan="4">Sin intervinientes registrados.</td></tr>'}</tbody>
  </table>

  <h2>Bitácora Cronológica (${entries.length} eventos)</h2>
  <table>
    <thead><tr><th>Fecha</th><th>Canal</th><th>Autor</th><th>Detalle</th></tr></thead>
    <tbody>${bitRows || '<tr><td colspan="4">Sin eventos registrados en bitácora.</td></tr>'}</tbody>
  </table>
</body>
</html>`;
}

async function buildBitacoraDocxInternal(
	expediente: TramiteExpediente,
	evaluacion: ResultadoEvaluacionMotor,
	entries: TramiteBitacoraEntry[],
	todayIso: string
) {
	const docx = await import('docx');
	const { Document, HeadingLevel, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } = docx;
	const honorario = calcularHonorarioTramite(expediente.financiero, evaluacion.config);

	const makeCell = (text: string, bold = false) =>
		new TableCell({
			children: [
				new Paragraph({
					children: [new TextRun({ text: String(text || '—'), bold, size: 20 })]
				})
			]
		});

	const invRows = [
		new TableRow({
			children: [makeCell('Rol', true), makeCell('Nombre', true), makeCell('Teléfono', true), makeCell('Correo', true)]
		}),
		...(expediente.intervinientes || []).map(
			(i) =>
				new TableRow({
					children: [
						makeCell(LABELS_ROL_INTERVINIENTE[i.rol] || i.rol),
						makeCell(i.nombre),
						makeCell(i.telefono || '—'),
						makeCell(i.email || '—')
					]
				})
		)
	];

	const reqRows = [
		new TableRow({
			children: [makeCell('Parte', true), makeCell('Tipo', true), makeCell('Requisito', true), makeCell('Estado', true)]
		}),
		...evaluacion.requisitos.map(
			(r) =>
				new TableRow({
					children: [
						makeCell(r.parte),
						makeCell(r.tipo),
						makeCell(r.concepto),
						makeCell(r.estatusEtiqueta)
					]
				})
		)
	];

	const bitRows = [
		new TableRow({
			children: [makeCell('Fecha', true), makeCell('Canal', true), makeCell('Autor', true), makeCell('Detalle', true)]
		}),
		...[...entries]
			.sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0))
			.map(
				(e) =>
					new TableRow({
						children: [
							makeCell((e.fechaIso || '').slice(0, 16).replace('T', ' ')),
							makeCell(e.canal.toUpperCase()),
							makeCell(e.autorNombre),
							makeCell(e.archivoNombre ? `${e.texto} [Archivo: ${e.archivoNombre}]` : e.texto)
						]
					})
			)
	];

	const doc = new Document({
		sections: [
			{
				children: [
					new Paragraph({
						text: `ATAIR Trámites 360 — ${expediente.folderName}`,
						heading: HeadingLevel.TITLE
					}),
					new Paragraph({
						children: [
							new TextRun({
								text: `${expediente.tipoOperacion} · ${expediente.modalidadCredito} · ID: ${expediente.id} · Corte: ${todayIso}`,
								size: 20
							})
						]
					}),
					new Paragraph({
						children: [
							new TextRun({
								text: `Avance Docs: ${evaluacion.resumen.docsCompletados}/${evaluacion.resumen.totalDocs} (${evaluacion.resumen.porcentajeDocs}%)  |  Datos: ${evaluacion.resumen.datosCompletados}/${evaluacion.resumen.totalDatos} (${evaluacion.resumen.porcentajeDatos}%)  |  Ruta: ${evaluacion.resumen.pasosCompletados}/${evaluacion.resumen.totalPasos} (${evaluacion.resumen.porcentajePasos}%)  |  ${honorario.etiqueta}: $${honorario.monto.toLocaleString('es-MX')} MXN`,
								size: 20,
								bold: true
							})
						]
					}),
					new Paragraph({ text: 'Intervinientes', heading: HeadingLevel.HEADING_2 }),
					new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: invRows }),
					new Paragraph({ text: 'Estatus de Requisitos', heading: HeadingLevel.HEADING_2 }),
					new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: reqRows }),
					new Paragraph({ text: 'Bitácora Cronológica', heading: HeadingLevel.HEADING_2 }),
					new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: bitRows })
				]
			}
		]
	});

	return { docx, doc };
}

export async function generateBitacoraDocxBlob(
	expediente: TramiteExpediente,
	evaluacion: ResultadoEvaluacionMotor,
	entries: TramiteBitacoraEntry[],
	todayIso: string = new Date().toISOString().slice(0, 10)
): Promise<Blob> {
	const { docx, doc } = await buildBitacoraDocxInternal(expediente, evaluacion, entries, todayIso);
	return docx.Packer.toBlob(doc);
}

export async function generateBitacoraDocxBuffer(
	expediente: TramiteExpediente,
	evaluacion: ResultadoEvaluacionMotor,
	entries: TramiteBitacoraEntry[],
	todayIso: string = new Date().toISOString().slice(0, 10)
): Promise<Buffer> {
	const { docx, doc } = await buildBitacoraDocxInternal(expediente, evaluacion, entries, todayIso);
	return docx.Packer.toBuffer(doc);
}
