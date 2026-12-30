<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { fade } from 'svelte/transition';
	import '../../styles/main.css';
	import { userProfile, userStore } from '$lib/firebase/authManager';
	import { isSandbox } from '$lib/firebase_toggle';
	import ConfiguradorParametrico from '$lib/components/tramites/ConfiguradorParametrico.svelte';
	import ConfiguracionMaestraModal from '$lib/components/tramites/ConfiguracionMaestraModal.svelte';
	import ChecklistControlado from '$lib/components/tramites/ChecklistControlado.svelte';
	import NuevoTramiteModal from '$lib/components/tramites/NuevoTramiteModal.svelte';
	import RutaCriticaGantt from '$lib/components/tramites/RutaCriticaGantt.svelte';
	import TramitesHealthMonitor from '$lib/components/tramites/TramitesHealthMonitor.svelte';
	import BovedaUploadPanel from '$lib/components/tramites/BovedaUploadPanel.svelte';
	import TramiteWhatsAppModal from '$lib/components/tramites/TramiteWhatsAppModal.svelte';
	import { calcularHonorarioTramite } from '$lib/tramites/rutaCriticaUtils';
	import {
		generateBitacoraDocxBlob,
		generateBitacoraPrintableHtml,
		generateInformativoHtml,
		type AudienciaReporte
	} from '$lib/tramites/exportadoresTramite';
	import {
		crearCatalogoMaestroInicial,
		LABELS_ROL_INTERVINIENTE
	} from '$lib/tramites/catalogoBaseTramites';
	import { contactsStore } from '$lib/stores/dataStore';
	import {
		CONFIG_DEFAULT_VENTA,
		evaluarRequisitosTramite,
		inferirConfiguracionDesdeExpediente,
		LABELS_ESTADO_CIVIL
	} from '$lib/tramites/motorRequisitos';
	import {
		addTramiteBitacoraEntry,
		createNewTramite,
		deleteTramite,
		describeModalidad,
		loadAllLocalExpedientes,
		loadPilotExpediente,
		resetConfiguracionMaestraToSeed,
		saveCapturedDatum,
		saveConfiguracionMaestra,
		saveIntervinientes,
		saveTramiteConfig,
		saveTramiteFechaBase,
		saveTramiteFinanciero,
		saveTramitePasos,
		subscribeConfiguracionMaestra,
		subscribeTramiteBitacora,
		subscribeTramites,
		syncPartesYIndices,
		syncPilotToFirestore,
		updateChecklistControlState
	} from '$lib/tramites/tramiteService';
	import type { CrearTramitePayload } from '$lib/tramites/tramiteService';
	import type {
		CanalBitacoraTramite,
		ConfiguracionMaestraTramites,
		ConfiguracionTramite,
		EstadoControlSistema,
		IntervinienteTramite,
		PasoTramite,
		RolInterviniente,
		TramiteBitacoraEntry,
		TramiteExpediente
	} from '$lib/tramites/tramiteTypes';

	let tramites: TramiteExpediente[] = [];
	let selectedId: string | null = null;
	let activeTab: 'checklist' | 'ruta' | 'bitacora' | 'configurador' | 'general' | 'financiero' | 'documentos' =
		'checklist';
	let savingRuta = false;
	let savingFinanciero = false;
	let finTipoHonorario: 'porcentaje' | 'fijo' = 'porcentaje';
	let finPorcentaje = 4;
	let finHonorarioFijo = 20000;
	let lastFinSyncId: string | null = null;

	// Reportes externos + Bitácora viva
	let reporteAudiencia: AudienciaReporte = 'comprador';
	let bitacoraEntries: TramiteBitacoraEntry[] = [];
	let unsubscribeBitacora: (() => void) | null = null;
	let lastBitacoraExpId: string | null = null;
	let nuevaBitCanal: CanalBitacoraTramite = 'manual';
	let nuevaBitTexto = '';
	let savingBitacora = false;
	let exportingDocx = false;
	let searchQuery = '';
	let notificationMsg = '';
	let firestoreStatus: 'conectado' | 'cargando' | 'solo_local' = 'cargando';
	let firestoreWarning = '';

	let modalNuevoOpen = false;
	let modalConfigMaestraOpen = false;
	let savingConfigMaestra = false;
	let creatingTramite = false;
	let uploadTargetReqId = '';
	let pilotLocalCache: TramiteExpediente | null = null;
	let localCacheExpedientes: TramiteExpediente[] = [];
	let configMaestra: ConfiguracionMaestraTramites = crearCatalogoMaestroInicial();
	let unsubscribeTramites: (() => void) | null = null;
	let unsubscribeConfigMaestra: (() => void) | null = null;

	// Formulario compacto de terceros / intervinientes
	let nuevoInvRol: RolInterviniente = 'notaria';
	let nuevoInvNombre = '';
	let nuevoInvTelefono = '';
	let nuevoInvEmail = '';
	let nuevoInvContactId = '';
	let savingIntervinientes = false;
	let waModalOpen = false;
	let waModalInterviniente: IntervinienteTramite | null = null;

	function openWhatsAppModal(inv: IntervinienteTramite) {
		waModalInterviniente = inv;
		waModalOpen = true;
	}

	const ROLES_TERCEROS: RolInterviniente[] = [
		'notaria',
		'valuador',
		'tramitador_infonavit',
		'broker',
		'abogado',
		'albacea',
		'coheredero',
		'otro'
	];

	function onSelectIntervinienteContact(id: string) {
		nuevoInvContactId = id;
		const c = ($contactsStore || []).find((x) => x.id === id);
		if (!c) return;
		nuevoInvNombre = `${c.name || ''} ${c.lastname || ''}`.trim();
		nuevoInvTelefono = c.telephon || '';
		nuevoInvEmail = c.email || '';
	}

	async function handleAddInterviniente() {
		if (!selectedTramite || !nuevoInvNombre.trim()) return;
		const nuevo: IntervinienteTramite = {
			id: `inv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
			rol: nuevoInvRol,
			nombre: nuevoInvNombre.trim(),
			telefono: nuevoInvTelefono.trim() || undefined,
			email: nuevoInvEmail.trim().toLowerCase() || undefined,
			contactId: nuevoInvContactId || undefined,
			esPrincipal: false
		};
		const nextList = [...(selectedTramite.intervinientes || []), nuevo];
		await persistIntervinientes(nextList, 'Interviniente agregado');
		nuevoInvNombre = '';
		nuevoInvTelefono = '';
		nuevoInvEmail = '';
		nuevoInvContactId = '';
	}

	async function handleRemoveInterviniente(invId: string) {
		if (!selectedTramite) return;
		const nextList = (selectedTramite.intervinientes || []).filter((i) => i.id !== invId);
		await persistIntervinientes(nextList, 'Interviniente eliminado');
	}

	async function persistIntervinientes(nextList: IntervinienteTramite[], msg: string) {
		if (!selectedTramite) return;
		const tId = selectedTramite.id;
		const syncedLocal = syncPartesYIndices({
			...selectedTramite,
			intervinientes: nextList
		});
		patchLocalTramite(tId, () => ({ ...syncedLocal, updatedAt: Date.now() }));
		if (firestoreStatus === 'conectado') {
			savingIntervinientes = true;
			await saveIntervinientes(tId, selectedTramite, nextList);
			savingIntervinientes = false;
		}
		showToast(msg);
	}

	const formatCurrency = (val: number | undefined) => {
		const num = Number(val || 0);
		if (isNaN(num)) return '$0.00';
		return new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(num);
	};

	function showToast(msg: string) {
		notificationMsg = msg;
		setTimeout(() => {
			if (notificationMsg === msg) notificationMsg = '';
		}, 3200);
	}

	function getMetricasCard(t: TramiteExpediente, maestra: ConfiguracionMaestraTramites = configMaestra) {
		const evalCard = evaluarRequisitosTramite(inferirConfiguracionDesdeExpediente(t), t, maestra);
		const res = evalCard.resumen;
		const pctTramite = res.porcentaje;
		const pctDocs = res.totalDocs > 0 ? Math.round((res.docsCompletados / res.totalDocs) * 100) : 0;
		const pctDatos = res.totalDatos > 0 ? Math.round((res.datosCompletados / res.totalDatos) * 100) : 0;
		return {
			evalCard,
			pctTramite,
			pctDocs,
			pctDatos,
			docsCompletados: res.docsCompletados,
			totalDocs: res.totalDocs,
			datosCompletados: res.datosCompletados,
			totalDatos: res.totalDatos,
			completados: res.completados,
			total: res.total
		};
	}

	async function inicializarExpedientes() {
		firestoreStatus = 'cargando';
		if (isSandbox) {
			localCacheExpedientes = await loadAllLocalExpedientes();
			pilotLocalCache = localCacheExpedientes[0] || null;
		} else {
			localCacheExpedientes = [];
			pilotLocalCache = null;
		}

		if (unsubscribeTramites) unsubscribeTramites();

		let pilotSyncAttempted = false;

		unsubscribeTramites = subscribeTramites(
			async (cloudList) => {
				firestoreStatus = 'conectado';
				firestoreWarning = '';

				if (isSandbox) {
					const pilotoCloud = cloudList.find((t) => t.id === 'TRAMITE-2026-001');
					const eqLocal = pilotLocalCache?.inmueble?.equipamientoIncluido || [];
					const eqCloud = pilotoCloud?.inmueble?.equipamientoIncluido || [];

					const localDocsCount = pilotLocalCache?.documentos?.length || 0;
					const cloudDocsCount = pilotoCloud?.documentos?.length || 0;
					const localUpdated = pilotLocalCache?.updatedAt || 0;
					const cloudUpdated = pilotoCloud?.updatedAt || 0;

					if (
						!pilotSyncAttempted &&
						pilotLocalCache &&
						(!pilotoCloud ||
							localUpdated > cloudUpdated ||
							localDocsCount > cloudDocsCount ||
							eqLocal.length > eqCloud.length)
					) {
						pilotSyncAttempted = true;
						const synced = await syncPilotToFirestore(pilotLocalCache);
						if (synced) return;
					}

					// En sandbox, unificar nube y locales para pruebas piloto
					const cloudIds = new Set(cloudList.map((t) => t.id));
					const faltantes = localCacheExpedientes.filter((loc) => !cloudIds.has(loc.id));
					const combined = [...cloudList, ...faltantes];

					tramites = combined;
					if (selectedId && !combined.some((t) => t.id === selectedId)) {
						selectedId = null;
					}
				} else {
					tramites = cloudList;
					if (selectedId && !cloudList.some((t) => t.id === selectedId)) {
						selectedId = null;
					}
				}
			},
			(err: unknown) => {
				console.warn('[Tramites] Error suscribiendo Firestore:', err);
				firestoreStatus = 'solo_local';
				const msg = err instanceof Error ? err.message : String(err);
				if (msg.toLowerCase().includes('permission')) {
					firestoreWarning =
						'Acceso restringido: inicia sesión en /login con una cuenta administradora autorizada (matchhomebr@gmail.com, emarines@live.com.mx o cla-ve@hotmail.com).';
				}
				tramites = isSandbox ? localCacheExpedientes : [];
				if (selectedId && !tramites.some((t) => t.id === selectedId)) {
					selectedId = null;
				}
			}
		);
		if (unsubscribeConfigMaestra) unsubscribeConfigMaestra();
		unsubscribeConfigMaestra = subscribeConfiguracionMaestra((cfg, seededNow) => {
			configMaestra = cfg;
			if (seededNow) {
				showToast('Catálogo maestro sembrado en Firebase');
			}
		});
	}

	async function handleSaveConfigMaestra(e: CustomEvent<{ config: ConfiguracionMaestraTramites }>) {
		savingConfigMaestra = true;
		configMaestra = e.detail.config;
		const res = await saveConfiguracionMaestra(e.detail.config);
		savingConfigMaestra = false;
		if (res.success) {
			showToast('Configuración maestra guardada en Firebase');
		} else {
			showToast('Cambio aplicado localmente (revisar conexión Firebase)');
		}
	}

	async function handleResetConfigMaestra() {
		savingConfigMaestra = true;
		const res = await resetConfiguracionMaestraToSeed();
		configMaestra = res.config;
		savingConfigMaestra = false;
		showToast('Catálogo base restaurado');
	}

	onMount(() => {
		inicializarExpedientes();
	});

	onDestroy(() => {
		if (unsubscribeTramites) unsubscribeTramites();
		if (unsubscribeConfigMaestra) unsubscribeConfigMaestra();
		if (unsubscribeBitacora) unsubscribeBitacora();
	});

	$: if (selectedId !== lastBitacoraExpId) {
		lastBitacoraExpId = selectedId;
		if (unsubscribeBitacora) {
			unsubscribeBitacora();
			unsubscribeBitacora = null;
		}
		bitacoraEntries = [];
		if (selectedId) {
			unsubscribeBitacora = subscribeTramiteBitacora(selectedId, (entries) => {
				bitacoraEntries = entries;
			});
		}
	}

	function downloadTextBlob(content: string, filename: string, mime = 'text/html;charset=utf-8') {
		const blob = new Blob([content], { type: mime });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = filename;
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
		setTimeout(() => URL.revokeObjectURL(url), 5000);
	}

	function openHtmlPreview(content: string) {
		const blob = new Blob([content], { type: 'text/html;charset=utf-8' });
		const url = URL.createObjectURL(blob);
		window.open(url, '_blank', 'noopener,noreferrer');
		setTimeout(() => URL.revokeObjectURL(url), 30000);
	}

	function handleDownloadInformativo() {
		if (!selectedTramite || !evaluacionActual) return;
		const html = generateInformativoHtml(selectedTramite, evaluacionActual, reporteAudiencia);
		const today = new Date().toISOString().slice(0, 10);
		const safeFolder = selectedTramite.folderName.replace(/\s+/g, '_');
		downloadTextBlob(html, `Avance_${safeFolder}_${reporteAudiencia}_${today}.html`);
		showToast(`Reporte HTML sanitizado (${reporteAudiencia}) descargado`);
	}

	function handlePreviewInformativo() {
		if (!selectedTramite || !evaluacionActual) return;
		const html = generateInformativoHtml(selectedTramite, evaluacionActual, reporteAudiencia);
		openHtmlPreview(html);
	}

	function handleExportBitacoraPdf() {
		if (!selectedTramite || !evaluacionActual) return;
		const html = generateBitacoraPrintableHtml(selectedTramite, evaluacionActual, bitacoraEntries);
		openHtmlPreview(html);
		showToast('Vista imprimible lista (usa Imprimir → Guardar como PDF)');
	}

	async function handleExportBitacoraDocx() {
		if (!selectedTramite || !evaluacionActual) return;
		exportingDocx = true;
		try {
			const blob = await generateBitacoraDocxBlob(selectedTramite, evaluacionActual, bitacoraEntries);
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			const today = new Date().toISOString().slice(0, 10);
			const safeFolder = selectedTramite.folderName.replace(/\s+/g, '_');
			a.href = url;
			a.download = `Bitacora_${safeFolder}_${today}.docx`;
			document.body.appendChild(a);
			a.click();
			document.body.removeChild(a);
			setTimeout(() => URL.revokeObjectURL(url), 5000);
			showToast('Bitácora Word (.docx) descargada');
		} catch (err) {
			console.error('[Tramites] Error exportando DOCX:', err);
			showToast('Error al generar el archivo Word (.docx)');
		} finally {
			exportingDocx = false;
		}
	}

	async function handleAddBitacora() {
		if (!selectedTramite || !nuevaBitTexto.trim()) return;
		savingBitacora = true;
		const res = await addTramiteBitacoraEntry(selectedTramite.id, {
			canal: nuevaBitCanal,
			direccion: 'interno',
			autorNombre: currentUserLabel,
			autorRol: 'admin',
			texto: nuevaBitTexto.trim(),
			esInterno: true
		});
		savingBitacora = false;
		if (res.success && res.entry) {
			if (firestoreStatus !== 'conectado') {
				bitacoraEntries = [res.entry, ...bitacoraEntries];
			}
			nuevaBitTexto = '';
			showToast('Registro guardado en bitácora');
		} else {
			showToast('No se pudo guardar en bitácora (revisar conexión)');
		}
	}

	$: filteredTramites = tramites.filter((t) => {
		if (!searchQuery.trim()) return true;
		const q = searchQuery.toLowerCase();
		return (
			(t.folderName || '').toLowerCase().includes(q) ||
			(t.partes?.vendedora?.nombre || '').toLowerCase().includes(q) ||
			(t.partes?.compradorTitular?.nombre || '').toLowerCase().includes(q) ||
			(t.inmueble?.calle || '').toLowerCase().includes(q) ||
			(t.modalidadCredito || '').toLowerCase().includes(q)
		);
	});

	$: selectedTramite = tramites.find((t) => t.id === selectedId) || null;

	$: configActual = selectedTramite
		? inferirConfiguracionDesdeExpediente(selectedTramite)
		: CONFIG_DEFAULT_VENTA;

	$: evaluacionActual = selectedTramite
		? evaluarRequisitosTramite(configActual, selectedTramite, configMaestra)
		: null;

	$: honorarioActual = selectedTramite
		? calcularHonorarioTramite(selectedTramite.financiero, configActual)
		: { tipo: 'porcentaje' as const, monto: 0, porcentaje: 4, etiqueta: 'Comisión inmobiliaria (4%)' };

	$: if (selectedTramite && selectedTramite.id !== lastFinSyncId) {
		lastFinSyncId = selectedTramite.id;
		const h = calcularHonorarioTramite(selectedTramite.financiero, configActual);
		finTipoHonorario = h.tipo;
		finPorcentaje = h.porcentaje || 4;
		finHonorarioFijo = h.tipo === 'fijo' ? h.monto : 20000;
	}

	async function handleSavePasos(e: CustomEvent<{ pasos: PasoTramite[] }>) {
		if (!selectedTramite) return;
		const tId = selectedTramite.id;
		const nextPasos = e.detail.pasos;
		patchLocalTramite(tId, (t) => ({
			...t,
			pasos: nextPasos,
			updatedAt: Date.now()
		}));
		if (firestoreStatus === 'conectado') {
			savingRuta = true;
			await saveTramitePasos(tId, nextPasos);
			savingRuta = false;
		}
		showToast('Ruta crítica actualizada');
	}

	async function handleSaveFechaBase(e: CustomEvent<{ fechaFirmaPromesa: string }>) {
		if (!selectedTramite) return;
		const tId = selectedTramite.id;
		const nuevaFecha = e.detail.fechaFirmaPromesa;
		const pasosSinFechasFijas = (selectedTramite.pasos || []).map((p) =>
			p.estado === 'completado'
				? p
				: { ...p, fechaInicio: undefined, fechaEstimada: undefined }
		);
		const tempExp = { ...selectedTramite, fechaFirmaPromesa: nuevaFecha, pasos: pasosSinFechasFijas };
		const recalc = evaluarRequisitosTramite(configActual, tempExp, configMaestra).pasos;
		patchLocalTramite(tId, (t) => ({
			...t,
			fechaFirmaPromesa: nuevaFecha,
			pasos: recalc,
			updatedAt: Date.now()
		}));
		if (firestoreStatus === 'conectado') {
			savingRuta = true;
			await saveTramiteFechaBase(tId, nuevaFecha, recalc);
			savingRuta = false;
		}
		showToast('Fechas de ruta crítica recalculadas');
	}

	async function handleUpdateDocMeta(
		e: CustomEvent<{ reqId: string; fechaEmisionDocumento?: string; observacion?: string }>
	) {
		if (!selectedTramite) return;
		const tId = selectedTramite.id;
		const { reqId, fechaEmisionDocumento, observacion } = e.detail;
		const prev = selectedTramite.controlChecklist?.[reqId] || { estado: 'pendiente' as EstadoControlSistema };
		const registro = {
			...prev,
			...(fechaEmisionDocumento !== undefined ? { fechaEmisionDocumento } : {}),
			...(observacion !== undefined ? { observacion } : {}),
			actualizadoEn: new Date().toISOString().slice(0, 10)
		};
		patchLocalTramite(tId, (t) => ({
			...t,
			controlChecklist: {
				...(t.controlChecklist || {}),
				[reqId]: registro
			},
			updatedAt: Date.now()
		}));
		if (firestoreStatus === 'conectado') {
			await updateChecklistControlState(tId, reqId, registro);
		}
		showToast('Fecha de emisión actualizada');
	}

	async function handleSaveHonorario() {
		if (!selectedTramite) return;
		const tId = selectedTramite.id;
		const precio = Number(selectedTramite.financiero?.precioPactado || 0);
		const esFijo = finTipoHonorario === 'fijo';
		const nextFin: TramiteExpediente['financiero'] = {
			...selectedTramite.financiero,
			tipoHonorario: finTipoHonorario,
			honorarioFijo: esFijo ? Math.max(0, Number(finHonorarioFijo || 0)) : undefined,
			porcentajeComisionInmobiliaria: esFijo ? 0 : Math.max(0, Number(finPorcentaje || 0)),
			comisionInmobiliariaPactada: esFijo
				? Math.max(0, Number(finHonorarioFijo || 0))
				: Math.round(precio * (Math.max(0, Number(finPorcentaje || 0)) / 100))
		};
		patchLocalTramite(tId, (t) => ({
			...t,
			financiero: nextFin,
			configuracion: {
				...inferirConfiguracionDesdeExpediente(t),
				esGestoriaHonorarioFijo: esFijo
			},
			updatedAt: Date.now()
		}));
		if (firestoreStatus === 'conectado') {
			savingFinanciero = true;
			await saveTramiteFinanciero(tId, nextFin, esFijo);
			savingFinanciero = false;
		}
		showToast('Esquema de honorarios guardado');
	}

	$: currentUserLabel =
		$userProfile?.displayName ||
		$userStore?.displayName ||
		$userProfile?.email ||
		'Enrique Marines (Admin)';

	function patchLocalTramite(tramiteId: string, updater: (t: TramiteExpediente) => TramiteExpediente) {
		tramites = tramites.map((t) => (t.id === tramiteId ? updater(t) : t));
	}

	async function handleConfigChange(e: CustomEvent<{ config: ConfiguracionTramite }>) {
		if (!selectedTramite) return;
		const tId = selectedTramite.id;
		const nextConfig = e.detail.config;
		const desc = describeModalidad(nextConfig);
		const prevEval = evaluarRequisitosTramite(nextConfig, selectedTramite, configMaestra);

		// Actualización reactiva instantánea
		patchLocalTramite(tId, (t) => ({
			...t,
			configuracion: nextConfig,
			tipoOperacion: desc.tipoOperacion,
			modalidadCredito: desc.modalidadCredito,
			updatedAt: Date.now()
		}));

		showToast(
			`Filtros actualizados: ${prevEval.resumen.totalDocs} documentos y ${prevEval.resumen.totalDatos} datos requeridos`
		);

		if (firestoreStatus === 'conectado') {
			const res = await saveTramiteConfig(tId, nextConfig);
			if (!res.success) {
				console.warn('Error guardando config en Firestore:', res.error);
			}
		}
	}

	async function handleToggleDoc(
		e: CustomEvent<{ reqId: string; nuevoEstado: EstadoControlSistema; validadoPor: string }>
	) {
		if (!selectedTramite) return;
		const tId = selectedTramite.id;
		const { reqId, nuevoEstado, validadoPor } = e.detail;
		const prev = selectedTramite.controlChecklist?.[reqId] || {};
		const registro = {
			...prev,
			estado: nuevoEstado,
			validadoPor,
			actualizadoEn: new Date().toISOString().slice(0, 10)
		};

		patchLocalTramite(tId, (t) => ({
			...t,
			controlChecklist: {
				...(t.controlChecklist || {}),
				[reqId]: registro
			},
			updatedAt: Date.now()
		}));

		showToast('Estado de requisito actualizado en el sistema');

		if (firestoreStatus === 'conectado') {
			await updateChecklistControlState(tId, reqId, registro);
		}
	}

	function handleRequestUploadForReq(e: CustomEvent<{ reqId: string }>) {
		uploadTargetReqId = e.detail.reqId;
		activeTab = 'documentos';
	}

	async function handleConfirmIa(
		e: CustomEvent<{
			reqId: string;
			iaDatosExtraidos?: Record<string, string>;
			validadoPor: string;
		}>
	) {
		if (!selectedTramite) return;
		const tId = selectedTramite.id;
		const { reqId, iaDatosExtraidos, validadoPor } = e.detail;
		const prev = selectedTramite.controlChecklist?.[reqId] || {};
		const registro = {
			...prev,
			estado: 'cotejado_admin' as EstadoControlSistema,
			validadoPor,
			actualizadoEn: new Date().toISOString().slice(0, 10)
		};

		const datosToCommit: Array<[string, string]> = [];
		const currentDatos = selectedTramite.datosCapturados || {};
		if (iaDatosExtraidos) {
			for (const [k, v] of Object.entries(iaDatosExtraidos)) {
				const cleanV = String(v || '').trim();
				if (cleanV && !(currentDatos[k] && String(currentDatos[k]).trim())) {
					datosToCommit.push([k, cleanV]);
				}
			}
		}

		patchLocalTramite(tId, (t) => {
			const nextDatos = { ...(t.datosCapturados || {}) };
			for (const [k, v] of datosToCommit) nextDatos[k] = v;
			return {
				...t,
				datosCapturados: nextDatos,
				controlChecklist: {
					...(t.controlChecklist || {}),
					[reqId]: registro
				},
				updatedAt: Date.now()
			};
		});

		if (firestoreStatus === 'conectado') {
			await updateChecklistControlState(tId, reqId, registro);
			for (const [k, v] of datosToCommit) {
				await saveCapturedDatum(tId, k, v, configActual);
			}
		}

		showToast(
			datosToCommit.length > 0
				? `IA confirmada y ${datosToCommit.length} dato(s) guardado(s)`
				: 'Documento detectado por IA confirmado'
		);
	}

	async function handleSaveDato(e: CustomEvent<{ campoClave: string; valor: string }>) {
		if (!selectedTramite) return;
		const tId = selectedTramite.id;
		const { campoClave, valor } = e.detail;

		patchLocalTramite(tId, (t) => {
			const updatedDatos = {
				...(t.datosCapturados || {}),
				[campoClave]: valor.trim()
			};
			const updatedPartes: TramiteExpediente['partes'] = {
				vendedora: { ...(t.partes?.vendedora || { nombre: '' }) },
				compradorTitular: { ...(t.partes?.compradorTitular || { nombre: '' }) },
				...(t.partes?.compradoraConyuge
					? { compradoraConyuge: { ...t.partes.compradoraConyuge } }
					: {})
			};
			if (campoClave === 'compradorTelefono') {
				updatedPartes.compradorTitular = {
					...updatedPartes.compradorTitular,
					telefono: valor.trim()
				};
			} else if (campoClave === 'compradorNombre') {
				updatedPartes.compradorTitular = {
					...updatedPartes.compradorTitular,
					nombre: valor.trim()
				};
			} else if (campoClave === 'compradorCurp') {
				updatedPartes.compradorTitular = {
					...updatedPartes.compradorTitular,
					curp: valor.trim()
				};
			} else if (campoClave === 'compradorRfc') {
				updatedPartes.compradorTitular = {
					...updatedPartes.compradorTitular,
					rfc: valor.trim()
				};
			} else if (campoClave === 'vendedorClabe') {
				updatedPartes.vendedora = {
					...updatedPartes.vendedora,
					clabeBancaria: valor.trim()
				};
			}
			return {
				...t,
				datosCapturados: updatedDatos,
				partes: updatedPartes,
				updatedAt: Date.now()
			};
		});

		showToast('Dato guardado y validado automáticamente');

		if (firestoreStatus === 'conectado') {
			await saveCapturedDatum(tId, campoClave, valor, configActual);
		}
	}

	async function handleCreateTramite(e: CustomEvent<CrearTramitePayload>) {
		creatingTramite = true;
		const res = await createNewTramite(e.detail);
		creatingTramite = false;

		if (res.success && res.tramite) {
			modalNuevoOpen = false;
			if (!tramites.some((t) => t.id === res.tramite?.id)) {
				tramites = [res.tramite, ...tramites];
			}
			selectedId = res.tramite.id;
			activeTab = 'checklist';
			showToast(`Expediente "${res.tramite.folderName}" guardado en Firestore`);
		} else {
			// Fallback local si Firestore tuviera bloqueo de permisos
			const now = Date.now();
			const fallbackTramite: TramiteExpediente = {
				id: `LOCAL-${now}`,
				folderName: e.detail.folderName,
				tipoOperacion: describeModalidad(e.detail.configuracion).tipoOperacion,
				modalidadCredito: describeModalidad(e.detail.configuracion).modalidadCredito,
				estadoTramite: 'Expediente Local (Simulador)',
				fechaApertura: new Date().toISOString().slice(0, 10),
				configuracion: e.detail.configuracion,
				datosCapturados: {
					compradorNombre: e.detail.compradorNombre,
					compradorTelefono: e.detail.compradorTelefono,
					vendedorNombre: e.detail.vendedorNombre,
					precioORentaPactado: e.detail.precioORenta ? String(e.detail.precioORenta) : ''
				},
				controlChecklist: {},
				inmueble: {
					calle: e.detail.calle || 'Por definir',
					numeroEscritura: '',
					numeroOficial: e.detail.numeroOficial || '',
					colonia: e.detail.colonia || 'Chihuahua',
					codigoPostal: '',
					ciudad: e.detail.ciudad || 'Chihuahua',
					estado: 'Chihuahua',
					claveCatastral: '',
					folioReal: '',
					superficieTerrenoM2: 0,
					superficieConstruccionM2: 0,
					antecedentePropiedad: {
						tipoActo: e.detail.configuracion.origenInmueble,
						numeroEscritura: '',
						volumen: '',
						fecha: '',
						notario: '',
						numeroNotaria: '',
						distrito: 'Morelos',
						rppInscripcion: '',
						rppFolio: '',
						rppLibro: '',
						rppSeccion: 'Primera',
						rppFecha: ''
					}
				},
				partes: {
					vendedora: {
						nombre: e.detail.vendedorNombre,
						telefono: e.detail.vendedorTelefono
					},
					compradorTitular: {
						nombre: e.detail.compradorNombre,
						telefono: e.detail.compradorTelefono
					}
				},
				financiero: {
					precioPactado:
						e.detail.configuracion.tipoOperacion === 'compraventa' ? e.detail.precioORenta : 0,
					rentaMensual:
						e.detail.configuracion.tipoOperacion === 'arrendamiento' ? e.detail.precioORenta : 0,
					apartadoEfectivo: 0,
					fechaApartado: new Date().toISOString().slice(0, 10),
					saldoRestante: e.detail.precioORenta,
					montoNetoInfonavit: 0,
					gapRecursosPropios: 0,
					comisionInmobiliariaPactada: 0
				},
				documentos: []
			};
			tramites = [fallbackTramite, ...tramites];
			selectedId = fallbackTramite.id;
			modalNuevoOpen = false;
			activeTab = 'checklist';
			showToast('Expediente creado en modo local (revisar reglas Firestore)');
		}
	}

	async function handleDeleteCurrent() {
		if (!selectedTramite || selectedTramite.id === 'TRAMITE-2026-001') return;
		const confirmDelete = window.confirm(
			`¿Eliminar permanentemente el expediente "${selectedTramite.folderName}"?`
		);
		if (!confirmDelete) return;
		const idToDelete = selectedTramite.id;
		await deleteTramite(idToDelete);
		tramites = tramites.filter((t) => t.id !== idToDelete);
		selectedId = null;
		showToast('Expediente eliminado');
	}
</script>

<svelte:head>
	<title>Trámites Paramétricos | ATAIR SGI</title>
</svelte:head>

<div class="page-container">
	{#if notificationMsg}
		<div class="toast" transition:fade>{notificationMsg}</div>
	{/if}

	<!-- HEADER PRINCIPAL -->
	<header class="module-header">
		<div class="header-content">
			<div class="badge-row">
				<span class="badge-tag">Módulo Oficial ATAIR SGI • COMPASS</span>
				<span class="sync-badge {firestoreStatus}">
					{#if firestoreStatus === 'conectado'}
						● Firestore Sincronizado
					{:else if firestoreStatus === 'cargando'}
						○ Conectando Firestore...
					{:else}
						▲ Modo Local
					{/if}
				</span>
			</div>
			<h1>Gestor Paramétrico de Trámites & Expedientes</h1>
			<p class="subtitle">
				Motor de reglas en cascada por tipo de operación, financiamiento, estado civil y situación jurídica. Checkboxes controlados automáticamente por el sistema.
			</p>
			{#if firestoreWarning}
				<div class="warning-strip">
					⚠️ {firestoreWarning}
					{#if !isSandbox}
						<a href="/login" style="color: inherit; font-weight: 700; text-decoration: underline; margin-left: 0.4rem;">Ir a Login</a>
					{/if}
				</div>
			{/if}
		</div>

		<div class="header-actions">
			<button
				type="button"
				class="btn-settings-gear"
				title="Configurar documentos, datos, pasos y dependencias"
				on:click={() => (modalConfigMaestraOpen = true)}
			>
				⚙️ Configurar
			</button>
			<button class="btn-refresh" on:click={inicializarExpedientes}>
				🔄 Sincronizar
			</button>
			<button class="btn-primary" on:click={() => (modalNuevoOpen = true)}>
				➕ Nuevo Trámite
			</button>
		</div>
	</header>

	<TramitesHealthMonitor
		{tramites}
		canPoll={firestoreStatus === 'conectado'}
		on:jobResolved={() => showToast('Cola de ingesta actualizada')}
	/>

	<!-- BARRA DE BÚSQUEDA Y MÉTRICAS -->
	<div class="controls-bar">
		<div class="search-box">
			<span class="search-icon">🔍</span>
			<input
				type="text"
				placeholder="Buscar por apellidos, comprador, vendedor o calle..."
				bind:value={searchQuery}
			/>
		</div>
		<div class="stats-pills">
			<div class="stat-pill">
				<span class="stat-num">{tramites.length}</span>
				<span class="stat-lbl">Expedientes</span>
			</div>
			{#if evaluacionActual}
				<div class="stat-pill active">
					<span class="stat-num">{evaluacionActual.resumen.porcentaje}%</span>
					<span class="stat-lbl">Integrado Actual</span>
				</div>
				<div class="stat-pill">
					<span class="stat-num">{evaluacionActual.alertas.length}</span>
					<span class="stat-lbl">Alertas Legales</span>
				</div>
			{/if}
		</div>
	</div>

	<!-- CONTENIDO: VISTA DE INICIO (SÓLO TARJETAS) O VISTA DE DETALLE -->
	{#if selectedId === null}
		<!-- ============================================================ -->
		<!-- VISTA DE INICIO: SÓLO LAS TARJETAS DE LOS TRÁMITES -->
		<!-- ============================================================ -->
		<section class="inicio-tramites-section" transition:fade={{ duration: 150 }}>
			<div class="inicio-header-row">
				<div class="inicio-title-col">
					<h2>Expedientes de Trámites</h2>
					<p class="inicio-desc">
						Selecciona una tarjeta para ver el expediente completo, cotejo documental y checklist notarial.
					</p>
				</div>
				<span class="badge-count-inicio">{filteredTramites.length} {filteredTramites.length === 1 ? 'trámite' : 'trámites'}</span>
			</div>

			<div class="tramites-cards-grid">
				{#each filteredTramites as t (t.id)}
					{@const m = getMetricasCard(t, configMaestra)}
					<button
						type="button"
						class="tramite-card"
						on:click={() => (selectedId = t.id)}
					>
						<div class="card-top">
							<span class="folder-name">📁 {t.folderName}</span>
							<span class="badge-credit">{t.modalidadCredito}</span>
						</div>

						<div class="property-line">
							📍 {t.inmueble?.calle || 'Domicilio por definir'}{#if t.inmueble?.numeroOficial} #{t.inmueble.numeroOficial}{/if}, {t.inmueble?.colonia || 'Chihuahua'}
						</div>

						<div class="parties-line">
							<span>Vend: {(t.partes?.vendedora?.nombre || 'N/A').split(' ').slice(0, 2).join(' ')}</span>
							<span>•</span>
							<span>Comp: {(t.partes?.compradorTitular?.nombre || 'N/A').split(' ')[0]}</span>
						</div>

						<!-- MÉTRICAS DE AVANCE (LOS 3 PORCENTAJES) -->
						<div class="card-metrics-box">
							<!-- 1. Porcentaje de avance del trámite -->
							<div class="metric-main-item">
								<div class="metric-main-header">
									<span class="metric-main-title">Avance del Trámite</span>
									<span class="metric-main-pct">{m.pctTramite}% <small>({m.completados}/{m.total})</small></span>
								</div>
								<div class="progress-track main-track">
									<div class="progress-fill fill-tramite" style="width: {m.pctTramite}%"></div>
								</div>
							</div>

							<!-- 2 y 3. Recepción de documentos y Recolección de información -->
							<div class="metrics-sub-row">
								<!-- Recepción de documentos -->
								<div class="sub-metric-pill docs-pill">
									<div class="sub-metric-header">
										<span class="sub-metric-tag">📄 Documentos</span>
										<span class="sub-metric-pct">{m.pctDocs}%</span>
									</div>
									<div class="progress-track sm-track">
										<div class="progress-fill fill-docs" style="width: {m.pctDocs}%"></div>
									</div>
									<span class="sub-metric-sub">{m.docsCompletados}/{m.totalDocs} recibidos</span>
								</div>

								<!-- Recolección de información necesaria -->
								<div class="sub-metric-pill info-pill">
									<div class="sub-metric-header">
										<span class="sub-metric-tag">📋 Información</span>
										<span class="sub-metric-pct">{m.pctDatos}%</span>
									</div>
									<div class="progress-track sm-track">
										<div class="progress-fill fill-info" style="width: {m.pctDatos}%"></div>
									</div>
									<span class="sub-metric-sub">{m.datosCompletados}/{m.totalDatos} datos</span>
								</div>
							</div>
						</div>

						<div class="card-bottom">
							<div class="price-tag">
								{formatCurrency(t.financiero?.precioPactado || t.financiero?.rentaMensual)}
							</div>
							<div class="card-action-hint">
								{#if m.evalCard.resumen.pasosBloqueados > 0}
									<span style="font-size:0.72rem;font-weight:700;padding:0.15rem 0.45rem;border-radius:999px;background:rgba(239,68,68,0.18);color:#f87171;margin-right:0.35rem;">
										🚨 {m.evalCard.resumen.pasosBloqueados} bloq.
									</span>
								{/if}
								<span>Ver expediente</span>
								<span class="arrow">→</span>
							</div>
						</div>
					</button>
				{:else}
					<div class="empty-state-grid">
						<div class="empty-icon">📂</div>
						<h3>No se encontraron trámites</h3>
						<p>No hay expedientes que coincidan con la búsqueda "{searchQuery}".</p>
					</div>
				{/each}
			</div>
		</section>
	{:else}
		<!-- ============================================================ -->
		<!-- VISTA DE DETALLE: EXPEDIENTE SELECCIONADO A ANCHO COMPLETO -->
		<!-- ============================================================ -->
		{#if selectedTramite && evaluacionActual}
			<div class="detalle-expediente-wrapper" transition:fade={{ duration: 150 }}>
				<!-- BARRA SUPERIOR DE RETORNO Y CAMBIO RÁPIDO -->
				<div class="detail-navigation-bar">
					<button
						type="button"
						class="btn-back-to-inicio"
						on:click={() => (selectedId = null)}
					>
						<span class="back-icon">←</span>
						<span>Volver a trámites</span>
					</button>

					<div class="detail-quick-switch">
						<label for="tramite-switcher" class="switch-label">Expediente:</label>
						<select
							id="tramite-switcher"
							class="switch-select"
							value={selectedTramite.id}
							on:change={(e) => (selectedId = e.currentTarget.value)}
						>
							{#each tramites as tr}
								<option value={tr.id}>
									📁 {tr.folderName} ({tr.modalidadCredito})
								</option>
							{/each}
						</select>
					</div>
				</div>

				<main class="main-expediente" transition:fade={{ duration: 150 }}>
					<!-- BANNER -->
					<div class="expediente-banner">
					<div class="banner-title-area">
						<div class="path-bread">📁 /tramites/{selectedTramite.folderName} • ID: {selectedTramite.id}</div>
						<h2>{selectedTramite.folderName}</h2>
						<p class="summary-text">
							<strong>{selectedTramite.tipoOperacion}</strong> •
							<strong>{selectedTramite.modalidadCredito}</strong> en
							{selectedTramite.inmueble?.colonia || 'Chihuahua'}, {selectedTramite.inmueble?.ciudad || 'Chihuahua'}.
						</p>
					</div>

					<div class="banner-actions-right">
						<div style="display:flex;align-items:center;gap:0.4rem;flex-wrap:wrap;justify-content:flex-end;margin-bottom:0.45rem;">
							<select
								bind:value={reporteAudiencia}
								title="Audiencia del reporte HTML informativo (sanitizado)"
								style="padding:0.35rem 0.5rem;border-radius:8px;border:1px solid var(--border);background:var(--surface-1);color:var(--text-1);font-size:0.76rem;"
							>
								<option value="comprador">HTML: Comprador</option>
								<option value="vendedor">HTML: Vendedor</option>
								<option value="tercero">HTML: Notaría / Tercero</option>
							</select>
							<button type="button" class="btn-secondary-sm" on:click={handleDownloadInformativo}>
								⬇️ HTML
							</button>
							<button type="button" class="btn-secondary-sm" on:click={handlePreviewInformativo}>
								🖨️ Vista / PDF
							</button>
						</div>
						{#if selectedTramite.contratoUrl}
							<div class="download-action">
								<a
									href={selectedTramite.contratoUrl}
									download={selectedTramite.contratoNombre || 'contrato.docx'}
									class="btn-download-contract"
								>
									📄 Descargar Contrato Word (.docx)
								</a>
								<span class="sub-download">Formato limpio • Comisión 4% • 50/50 penalización</span>
							</div>
						{:else}
							<div class="action-buttons-row">
								<button
									class="btn-secondary-sm"
									on:click={() => (activeTab = 'configurador')}
								>
									⚙️ Ajustar Variables
								</button>
								<button class="btn-danger-sm" on:click={handleDeleteCurrent}>
									🗑️ Eliminar
								</button>
							</div>
						{/if}
					</div>
				</div>

				<!-- TABS -->
				<nav class="tabs-nav">
					<button
						class="tab-btn"
						class:active={activeTab === 'checklist'}
						on:click={() => (activeTab = 'checklist')}
					>
						📋 Checklist Controlado
						<span class="badge-alert">
							{evaluacionActual.resumen.total - evaluacionActual.resumen.completados}
						</span>
					</button>
					<button
						class="tab-btn"
						class:active={activeTab === 'ruta'}
						on:click={() => (activeTab = 'ruta')}
					>
						📈 Ruta Crítica
						{#if evaluacionActual.resumen.pasosBloqueados > 0}
							<span class="badge-alert">🚨 {evaluacionActual.resumen.pasosBloqueados}</span>
						{:else}
							<span class="badge-info-tab">{evaluacionActual.resumen.porcentajePasos}%</span>
						{/if}
					</button>
					<button
						class="tab-btn"
						class:active={activeTab === 'bitacora'}
						on:click={() => (activeTab = 'bitacora')}
					>
						📝 Bitácora
						<span class="badge-info-tab">{bitacoraEntries.length}</span>
					</button>
					<button
						class="tab-btn"
						class:active={activeTab === 'configurador'}
						on:click={() => (activeTab = 'configurador')}
					>
						⚙️ Configurador de Variables
						{#if evaluacionActual.alertas.length > 0}
							<span class="badge-info-tab">{evaluacionActual.alertas.length}</span>
						{/if}
					</button>
					<button
						class="tab-btn"
						class:active={activeTab === 'general'}
						on:click={() => (activeTab = 'general')}
					>
						👥 Generales
					</button>
					<button
						class="tab-btn"
						class:active={activeTab === 'financiero'}
						on:click={() => (activeTab = 'financiero')}
					>
						💰 Financiero
					</button>
					<button
						class="tab-btn"
						class:active={activeTab === 'documentos'}
						on:click={() => (activeTab = 'documentos')}
					>
						📂 Bóveda ({selectedTramite.documentos?.length || 0})
					</button>
				</nav>

				<!-- CONTENIDO -->
				<div class="tab-body">
					{#if activeTab === 'checklist'}
						<!-- RESUMEN ACTIVO DE VARIABLES DEL FILTRO -->
						<div class="active-rules-banner">
							<div class="rules-summary-text">
								<strong>Reglas Aplicadas:</strong>
								{selectedTramite.tipoOperacion} • {selectedTramite.modalidadCredito} •
								Comprador: {configActual.comprador.tipoPersona === 'moral'
									? 'Persona Moral'
									: configActual.comprador.estadoCivil === 'casado'
										? `Casado (${configActual.comprador.regimenConyugal === 'separacion_bienes' ? 'Sep. Bienes' : 'Soc. Conyugal'})`
										: LABELS_ESTADO_CIVIL[configActual.comprador.estadoCivil]}
								• Vendedor: {configActual.vendedor.tipoPersona === 'moral'
									? 'Persona Moral'
									: configActual.vendedor.estadoCivil === 'casado'
										? `Casado (${configActual.vendedor.regimenConyugal === 'separacion_bienes' ? 'Sep. Bienes' : 'Soc. Conyugal'})`
										: LABELS_ESTADO_CIVIL[configActual.vendedor.estadoCivil]}
							</div>
							<button class="btn-link-cfg" on:click={() => (activeTab = 'configurador')}>
								⚙️ Cambiar filtros / variables
							</button>
						</div>

						<ChecklistControlado
							expediente={selectedTramite}
							evaluacion={evaluacionActual}
							currentUserName={currentUserLabel}
							on:toggleDoc={handleToggleDoc}
							on:saveDato={handleSaveDato}
							on:updateDocMeta={handleUpdateDocMeta}
							on:confirmIa={handleConfirmIa}
							on:requestUpload={handleRequestUploadForReq}
						/>
					{/if}

					{#if activeTab === 'ruta'}
						<RutaCriticaGantt
							expediente={selectedTramite}
							evaluacion={evaluacionActual}
							saving={savingRuta}
							on:savePasos={handleSavePasos}
							on:saveFechaBase={handleSaveFechaBase}
						/>
					{/if}

					{#if activeTab === 'bitacora'}
						<div class="detail-card" transition:fade={{ duration: 150 }}>
							<div class="card-title" style="flex-wrap:wrap;gap:0.5rem;">
								<span>Bitácora Cronológica del Expediente ({bitacoraEntries.length})</span>
								<div style="display:flex;gap:0.45rem;flex-wrap:wrap;">
									<button type="button" class="btn-secondary-sm" on:click={handleExportBitacoraPdf}>
										🖨️ Exportar Bitácora PDF
									</button>
									<button
										type="button"
										class="btn-primary-sm"
										disabled={exportingDocx}
										on:click={handleExportBitacoraDocx}
									>
										{exportingDocx ? 'Generando...' : '📝 Descargar Word (.docx)'}
									</button>
								</div>
							</div>

							<div style="display:flex;gap:0.5rem;flex-wrap:wrap;margin-bottom:1rem;padding:0.75rem;border-radius:10px;background:var(--surface-1);border:1px solid var(--border);">
								<select
									bind:value={nuevaBitCanal}
									style="padding:0.45rem;border-radius:8px;border:1px solid var(--border);background:var(--surface-card);color:var(--text-1);font-size:0.82rem;"
								>
									<option value="manual">📝 Nota / Llamada</option>
									<option value="whatsapp">💬 WhatsApp</option>
									<option value="gmail">✉️ Correo</option>
								</select>
								<input
									type="text"
									placeholder="Registrar llamada, acuerdo o seguimiento del trámite..."
									bind:value={nuevaBitTexto}
									on:keydown={(e) => {
										if (e.key === 'Enter') handleAddBitacora();
									}}
									style="flex:1;min-width:220px;padding:0.45rem 0.65rem;border-radius:8px;border:1px solid var(--border);background:var(--surface-card);color:var(--text-1);font-size:0.84rem;"
								/>
								<button
									type="button"
									class="btn-primary-sm"
									disabled={savingBitacora || !nuevaBitTexto.trim()}
									on:click={handleAddBitacora}
								>
									{savingBitacora ? 'Guardando...' : '➕ Agregar'}
								</button>
							</div>

							{#if bitacoraEntries.length > 0}
								<div style="display:flex;flex-direction:column;gap:0.55rem;">
									{#each bitacoraEntries as entry (entry.id)}
										<div style="padding:0.7rem 0.9rem;border-radius:10px;background:var(--surface-1);border:1px solid var(--border);">
											<div style="display:flex;align-items:center;justify-content:space-between;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.25rem;">
												<div style="display:flex;align-items:center;gap:0.45rem;">
													<span style="font-size:0.7rem;font-weight:800;text-transform:uppercase;padding:0.15rem 0.45rem;border-radius:999px;background:rgba(56,189,248,0.16);color:#38bdf8;">
														{entry.canal}
													</span>
													<strong style="font-size:0.84rem;color:var(--text-1);">{entry.autorNombre}</strong>
												</div>
												<span style="font-size:0.74rem;color:var(--text-muted);">
													{(entry.fechaIso || '').slice(0, 16).replace('T', ' ')}
												</span>
											</div>
											<p style="margin:0;font-size:0.85rem;color:var(--text-1);white-space:pre-wrap;">{entry.texto}</p>
											{#if entry.driveWebViewLink}
												<a
													href={entry.driveWebViewLink}
													target="_blank"
													rel="noopener noreferrer"
													style="display:inline-block;margin-top:0.3rem;font-size:0.76rem;color:#38bdf8;text-decoration:underline;"
												>
													📎 Ver archivo en Drive: {entry.archivoNombre || 'Abrir'}
												</a>
											{/if}
										</div>
									{/each}
								</div>
							{:else}
								<div class="empty-vault">
									Aún no hay registros en la bitácora de este expediente. Agrega el primer acuerdo arriba o exporta cuando tengas movimientos.
								</div>
							{/if}
						</div>
					{/if}

					{#if activeTab === 'configurador'}
						<div transition:fade={{ duration: 150 }}>
							<div class="cfg-intro-bar">
								<div>
									<h3>Motor Dinámico de Requisitos (Filtros en Cascada)</h3>
									<p>
										Al modificar cualquier variable del trato, las listas de documentos, datos requeridos y alertas notariales se recalcularán al instante y se guardarán en Firestore.
									</p>
								</div>
								<button class="btn-primary-sm" on:click={() => (activeTab = 'checklist')}>
									Ver Checklist Filtrado ({evaluacionActual.resumen.total} reqs) →
								</button>
							</div>

							<ConfiguradorParametrico
								config={configActual}
								alertas={evaluacionActual.alertas}
								on:change={handleConfigChange}
							/>
						</div>
					{/if}

					{#if activeTab === 'general'}
						<div class="grid-2-cols" transition:fade={{ duration: 150 }}>
							<!-- VENDEDORA -->
							<div class="detail-card">
								<div class="card-title">
									<span>Parte Propietaria / Enajenante</span>
									<span class="badge-status-green">
										{selectedTramite.partes.vendedora?.estadoCivil || configActual.vendedor.estadoCivil}
									</span>
								</div>
								<div class="field-row">
									<span class="field-lbl">Nombre:</span>
									<span>{selectedTramite.partes.vendedora?.nombre || 'Por definir'}</span>
								</div>
								{#if selectedTramite.partes.vendedora?.nombreEnEscritura}
									<div class="field-row">
										<span class="field-lbl">En Escritura:</span>
										<span class="text-dim">{selectedTramite.partes.vendedora.nombreEnEscritura}</span>
									</div>
								{/if}
								<div class="field-row">
									<span class="field-lbl">CURP:</span>
									<span class="code-span">{selectedTramite.partes.vendedora?.curp || 'Por capturar'}</span>
								</div>
								<div class="field-row">
									<span class="field-lbl">RFC SAT:</span>
									<span class="code-span">{selectedTramite.datosCapturados?.vendedorRfc || selectedTramite.partes.vendedora?.rfc || 'Pendiente'}</span>
								</div>
								<div class="field-row">
									<span class="field-lbl">Teléfono:</span>
									<span>{selectedTramite.datosCapturados?.vendedorTelefono || selectedTramite.partes.vendedora?.telefono || 'Sin registrar'}</span>
								</div>
								<div class="field-row">
									<span class="field-lbl">Email:</span>
									<span>{selectedTramite.datosCapturados?.vendedorEmail || selectedTramite.partes.vendedora?.email || 'Sin registrar'}</span>
								</div>
								<div class="field-row">
									<span class="field-lbl">Domicilio:</span>
									<span>{selectedTramite.partes.vendedora?.domicilio || 'Por definir'}</span>
								</div>
							</div>

							<!-- COMPRADOR -->
							<div class="detail-card">
								<div class="card-title">
									<span>Parte Adquirente / Arrendatario</span>
									<span class="badge-status-blue">{selectedTramite.modalidadCredito}</span>
								</div>
								<div class="sub-party">
									<div class="sub-party-title">
										Titular: {selectedTramite.partes.compradorTitular?.nombre || 'Por definir'}
									</div>
									<div class="field-row">
										<span class="field-lbl">CURP:</span>
										<span class="code-span">
											{selectedTramite.datosCapturados?.compradorCurp || selectedTramite.partes.compradorTitular?.curp || 'Pendiente'}
										</span>
									</div>
									<div class="field-row">
										<span class="field-lbl">NSS:</span>
										<span class="code-span highlight">
											{selectedTramite.datosCapturados?.compradorNss || selectedTramite.partes.compradorTitular?.nss || 'Pendiente'}
										</span>
									</div>
									<div class="field-row">
										<span class="field-lbl">Teléfono:</span>
										<span>
											{selectedTramite.datosCapturados?.compradorTelefono || selectedTramite.partes.compradorTitular?.telefono || 'Sin registrar'}
										</span>
									</div>
									<div class="field-row">
										<span class="field-lbl">Email:</span>
										<span>
											{selectedTramite.datosCapturados?.compradorEmail || selectedTramite.partes.compradorTitular?.email || 'Sin registrar'}
										</span>
									</div>
									{#if selectedTramite.partes.compradorTitular?.infonavit}
										<div class="field-row">
											<span class="field-lbl">Crédito / Subcuenta:</span>
											<span>
												{formatCurrency(selectedTramite.partes.compradorTitular.infonavit.montoCredito)} + {formatCurrency(selectedTramite.partes.compradorTitular.infonavit.saldoSubcuentaVivienda)} SSV
											</span>
										</div>
									{/if}
								</div>

								{#if selectedTramite.partes.compradoraConyuge || (configActual.comprador.estadoCivil === 'casado' && configActual.comprador.regimenConyugal === 'sociedad_conyugal')}
									<div class="sub-party mt-2">
										<div class="sub-party-title">
											Cónyuge (Compradora): {selectedTramite.datosCapturados?.compradorConyugeNombre || selectedTramite.partes.compradoraConyuge?.nombre || 'Por capturar'}
										</div>
										<div class="field-row">
											<span class="field-lbl">CURP:</span>
											<span class="code-span">
												{selectedTramite.datosCapturados?.compradorConyugeCurp || selectedTramite.partes.compradoraConyuge?.curp || 'Pendiente'}
											</span>
										</div>
										<div class="field-row">
											<span class="field-lbl">NSS:</span>
											<span class="code-span highlight">
												{selectedTramite.datosCapturados?.compradorConyugeNss || selectedTramite.partes.compradoraConyuge?.nss || 'N/A'}
											</span>
										</div>
										<div class="field-row">
											<span class="field-lbl">Teléfono:</span>
											<span>
												{selectedTramite.datosCapturados?.compradorConyugeTelefono || selectedTramite.partes.compradoraConyuge?.telefono || 'Sin registrar'}
											</span>
										</div>
										<div class="field-row">
											<span class="field-lbl">Email:</span>
											<span>
												{selectedTramite.datosCapturados?.compradorConyugeEmail || selectedTramite.partes.compradoraConyuge?.email || 'Sin registrar'}
											</span>
										</div>
									</div>
								{/if}
							</div>

							<!-- INMUEBLE -->
							<div class="detail-card full-width">
								<div class="card-title">
									<span>Inmueble y Datos Registrales</span>
									<span class="badge-status-purple">
										{selectedTramite.inmueble?.antecedentePropiedad?.numeroEscritura
											? `Escritura ${selectedTramite.inmueble.antecedentePropiedad.numeroEscritura}`
											: configActual.origenInmueble}
									</span>
								</div>
								<div class="grid-3-cols">
									<div class="field-col">
										<span class="field-lbl">Ubicación:</span>
										<span>
											{selectedTramite.inmueble?.calle || 'N/A'} #{selectedTramite.inmueble?.numeroOficial || 'S/N'}
											{#if selectedTramite.inmueble?.numeroEscritura}
												(en escritura: {selectedTramite.inmueble.numeroEscritura})
											{/if}
										</span>
									</div>
									<div class="field-col">
										<span class="field-lbl">Clave Catastral / Folio Real:</span>
										<span class="code-span">
											{selectedTramite.datosCapturados?.claveCatastral || selectedTramite.inmueble?.claveCatastral || 'Pendiente'}
											•
											{selectedTramite.datosCapturados?.folioReal || selectedTramite.inmueble?.folioReal || 'Pendiente'}
										</span>
									</div>
									<div class="field-col">
										<span class="field-lbl">Superficies:</span>
										<span>
											Terreno: {selectedTramite.inmueble?.superficieTerrenoM2 || 0} m² • Constr: {selectedTramite.inmueble?.superficieConstruccionM2 || 0} m²
										</span>
									</div>
								</div>

								{#if selectedTramite.inmueble?.equipamientoIncluido && selectedTramite.inmueble.equipamientoIncluido.length > 0}
									<div class="equipment-box">
										<div class="equipment-title">🍳 Equipamiento que se queda funcionando:</div>
										<div class="equipment-tags">
											{#each selectedTramite.inmueble.equipamientoIncluido as eq}
												<span class="eq-tag">✓ {eq}</span>
											{/each}
										</div>
									</div>
								{/if}
							</div>

							<!-- DIRECTORIO DE INTERVINIENTES Y TERCEROS -->
							<div class="detail-card full-width">
								<div class="card-title">
									<span>Directorio de Intervinientes y Terceros ({(selectedTramite.intervinientes || []).length})</span>
									<span class="badge-status-blue">Índices WA / Gmail activos</span>
								</div>

								{#if (selectedTramite.intervinientes || []).length > 0}
									<div class="inv-list" style="display:flex;flex-direction:column;gap:0.45rem;margin-bottom:0.9rem;">
										{#each selectedTramite.intervinientes || [] as inv (inv.id)}
											<div style="display:flex;align-items:center;justify-content:space-between;gap:0.75rem;flex-wrap:wrap;padding:0.55rem 0.75rem;border-radius:8px;background:var(--surface-1);border:1px solid var(--border);">
												<div style="display:flex;align-items:center;gap:0.55rem;flex-wrap:wrap;">
													<span style="font-size:0.72rem;font-weight:700;padding:0.18rem 0.5rem;border-radius:999px;background:rgba(56,189,248,0.16);color:#38bdf8;">
														{LABELS_ROL_INTERVINIENTE[inv.rol] || inv.rol}
													</span>
													<strong style="font-size:0.86rem;">{inv.nombre}</strong>
													{#if inv.telefono}
														<span class="code-span" style="font-size:0.76rem;">📞 {inv.telefono}</span>
													{/if}
													{#if inv.email}
														<span class="code-span" style="font-size:0.76rem;">✉️ {inv.email}</span>
													{/if}
												</div>
												<div style="display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap;">
													{#if inv.telefono}
														<button
															type="button"
															class="btn-primary-sm"
															style="background:rgba(37,211,102,0.16);color:#4ade80;border:1px solid rgba(37,211,102,0.38);"
															on:click={() => openWhatsAppModal(inv)}
														>
															💬 WhatsApp
														</button>
													{/if}
													{#if !inv.esPrincipal}
														<button
															type="button"
															class="btn-danger-sm"
															disabled={savingIntervinientes}
															on:click={() => handleRemoveInterviniente(inv.id)}
														>
															Quitar
														</button>
													{:else}
														<span style="font-size:0.72rem;color:var(--text-muted);">Principal (SSOT)</span>
													{/if}
												</div>
											</div>
										{/each}
									</div>
								{/if}

								<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:0.5rem;padding-top:0.6rem;border-top:1px solid var(--border);">
									<select bind:value={nuevoInvRol} style="padding:0.45rem;border-radius:8px;border:1px solid var(--border);background:var(--surface-1);color:var(--text-1);">
										{#each ROLES_TERCEROS as r}
											<option value={r}>{LABELS_ROL_INTERVINIENTE[r]}</option>
										{/each}
									</select>
									{#if ($contactsStore || []).length > 0}
										<select
											value={nuevoInvContactId}
											on:change={(e) => onSelectIntervinienteContact(e.currentTarget.value)}
											style="padding:0.45rem;border-radius:8px;border:1px solid var(--border);background:var(--surface-1);color:var(--text-1);"
										>
											<option value="">-- Vincular contacto CRM --</option>
											{#each $contactsStore.slice(0, 80) as c}
												<option value={c.id}>{c.name} {c.lastname} ({c.telephon || 'sin tel'})</option>
											{/each}
										</select>
									{/if}
									<input
										type="text"
										placeholder="Nombre (ej. Lic. Berenice Peña)"
										bind:value={nuevoInvNombre}
										style="padding:0.45rem 0.6rem;border-radius:8px;border:1px solid var(--border);background:var(--surface-1);color:var(--text-1);"
									/>
									<input
										type="text"
										placeholder="Teléfono (10 dígitos)"
										bind:value={nuevoInvTelefono}
										style="padding:0.45rem 0.6rem;border-radius:8px;border:1px solid var(--border);background:var(--surface-1);color:var(--text-1);"
									/>
									<input
										type="email"
										placeholder="Correo electrónico"
										bind:value={nuevoInvEmail}
										style="padding:0.45rem 0.6rem;border-radius:8px;border:1px solid var(--border);background:var(--surface-1);color:var(--text-1);"
									/>
									<button
										type="button"
										class="btn-primary-sm"
										disabled={savingIntervinientes || !nuevoInvNombre.trim()}
										on:click={handleAddInterviniente}
									>
										➕ Agregar tercero
									</button>
								</div>
							</div>
						</div>
					{/if}

					{#if activeTab === 'financiero'}
						<div class="financial-container" transition:fade={{ duration: 150 }}>
							{#if configActual.tipoOperacion === 'arrendamiento'}
								<div class="financial-cards-row">
									<div class="fin-stat-card">
										<div class="fin-lbl">Renta Mensual Pactada</div>
										<div class="fin-val">{formatCurrency(selectedTramite.financiero?.rentaMensual || selectedTramite.financiero?.precioPactado)}</div>
										<div class="fin-sub">Canon Mensual</div>
									</div>
									<div class="fin-stat-card green">
										<div class="fin-lbl">Depósito en Garantía</div>
										<div class="fin-val">{formatCurrency(selectedTramite.financiero?.depositoGarantia || selectedTramite.financiero?.rentaMensual)}</div>
										<div class="fin-sub">Resguardo</div>
									</div>
								</div>
							{:else}
								<div class="financial-cards-row">
									<div class="fin-stat-card">
										<div class="fin-lbl">Precio Pactado</div>
										<div class="fin-val">{formatCurrency(selectedTramite.financiero?.precioPactado)}</div>
										<div class="fin-sub">Operación Total</div>
									</div>
									<div class="fin-stat-card green">
										<div class="fin-lbl">Apartado en Garantía</div>
										<div class="fin-val">{formatCurrency(selectedTramite.financiero?.apartadoEfectivo)}</div>
										<div class="fin-sub">{selectedTramite.financiero?.fechaApartado || ''}</div>
									</div>
									<div class="fin-stat-card blue">
										<div class="fin-lbl">Neto Crédito</div>
										<div class="fin-val">{formatCurrency(selectedTramite.financiero?.montoNetoInfonavit)}</div>
										<div class="fin-sub">{selectedTramite.modalidadCredito}</div>
									</div>
									<div class="fin-stat-card orange">
										<div class="fin-lbl">Recursos Propios (Gap)</div>
										<div class="fin-val">{formatCurrency(selectedTramite.financiero?.gapRecursosPropios)}</div>
										<div class="fin-sub">A pagar en Notaría</div>
									</div>
								</div>

								<div class="detail-card mt-3">
									<div class="card-title">
										<span>Condiciones Comerciales Match Home</span>
										<span class="badge-status-green">
											{#if honorarioActual.tipo === 'fijo'}
												Gestoría · Honorario Fijo
											{:else}
												Pacto {honorarioActual.porcentaje}% • 50/50
											{/if}
										</span>
									</div>
									<div class="grid-2-cols">
										<div class="commission-box">
											<div class="box-head">
												{honorarioActual.etiqueta}
											</div>
											<div class="box-number">
												{formatCurrency(honorarioActual.monto)}
											</div>
											<p class="box-desc">
												{#if honorarioActual.tipo === 'fijo'}
													Honorario fijo pactado por gestoría notarial/hipotecaria (sin % sobre el precio).
												{:else}
													Honorarios sobre precio total al momento de la escritura.
												{/if}
											</p>
										</div>
										<div class="commission-box">
											<div class="box-head">Pena Convencional</div>
											<div class="box-number">50% Afectado / 50% Inmobiliaria</div>
											<p class="box-desc">Reparto equitativo de pena ante revocación injustificada.</p>
										</div>
									</div>

									<div style="display:flex;gap:0.6rem;flex-wrap:wrap;align-items:flex-end;margin-top:0.85rem;padding-top:0.75rem;border-top:1px solid var(--border);">
										<div style="display:flex;flex-direction:column;gap:0.2rem;">
											<label for="fin-tipo" style="font-size:0.72rem;color:var(--text-muted);font-weight:600;">Tipo de Honorario</label>
											<select
												id="fin-tipo"
												bind:value={finTipoHonorario}
												style="padding:0.4rem 0.55rem;border-radius:8px;border:1px solid var(--border);background:var(--surface-1);color:var(--text-1);font-size:0.82rem;"
											>
												<option value="porcentaje">Comisión Porcentual (%)</option>
												<option value="fijo">Honorario Fijo ($ MXN — Gestoría)</option>
											</select>
										</div>
										{#if finTipoHonorario === 'fijo'}
											<div style="display:flex;flex-direction:column;gap:0.2rem;">
												<label for="fin-fijo" style="font-size:0.72rem;color:var(--text-muted);font-weight:600;">Monto Fijo ($ MXN)</label>
												<input
													id="fin-fijo"
													type="number"
													min="0"
													bind:value={finHonorarioFijo}
													style="padding:0.4rem 0.55rem;border-radius:8px;border:1px solid var(--border);background:var(--surface-1);color:var(--text-1);font-size:0.82rem;width:150px;"
												/>
											</div>
										{:else}
											<div style="display:flex;flex-direction:column;gap:0.2rem;">
												<label for="fin-pct" style="font-size:0.72rem;color:var(--text-muted);font-weight:600;">Porcentaje (%)</label>
												<input
													id="fin-pct"
													type="number"
													min="0"
													step="0.5"
													bind:value={finPorcentaje}
													style="padding:0.4rem 0.55rem;border-radius:8px;border:1px solid var(--border);background:var(--surface-1);color:var(--text-1);font-size:0.82rem;width:100px;"
												/>
											</div>
										{/if}
										<button
											type="button"
											class="btn-primary-sm"
											disabled={savingFinanciero}
											on:click={handleSaveHonorario}
										>
											💾 Guardar esquema
										</button>
									</div>
								</div>
							{/if}
						</div>
					{/if}

					{#if activeTab === 'documentos'}
						<div class="vault-container" transition:fade={{ duration: 150 }}>
							<div class="vault-header">
								<h3>Archivos en Bóveda ({selectedTramite.folderName})</h3>
								<span class="vault-count">{selectedTramite.documentos?.length || 0} archivos indexados</span>
							</div>

							<BovedaUploadPanel
								expediente={selectedTramite}
								requisitosDocs={evaluacionActual.requisitos.filter((r) => r.tipo === 'documento')}
								preselectedReqId={uploadTargetReqId}
								on:uploaded={(ev) => {
									uploadTargetReqId = '';
									showToast(`Archivo archivado en Drive: ${ev.detail.driveFileName}`);
								}}
							/>

							{#if selectedTramite.documentos && selectedTramite.documentos.length > 0}
								<div class="vault-grid">
									{#each selectedTramite.documentos as docItem}
										<div class="doc-card">
											<div class="doc-icon">
												{#if docItem.nombre.endsWith('.docx')}📝{:else if docItem.nombre.endsWith('.pdf')}📕{:else if docItem.nombre.endsWith('.xlsx')}📊{:else}🖼️{/if}
											</div>
											<div class="doc-info">
												<div class="doc-name" title={docItem.nombre}>{docItem.nombre}</div>
												<div class="doc-type">{docItem.tipo} • <span class="doc-ok">✓ {docItem.estatus}</span></div>
											</div>
											<div class="doc-actions">
												<a
													href={docItem.url || `/tramites/${encodeURIComponent(selectedTramite.folderName)}/${encodeURIComponent(docItem.nombre)}`}
													download={docItem.url?.includes('drive.google.com') ? undefined : docItem.nombre}
													class="btn-download-sm"
													target="_blank"
													rel="noopener noreferrer"
												>
													{docItem.url?.includes('drive.google.com') ? '📂 Abrir Drive' : '⬇️ Descargar'}
												</a>
											</div>
										</div>
									{/each}
								</div>
							{:else}
								<div class="empty-vault">
									Aún no hay archivos cargados en este expediente. Usa el panel de arriba para subir PDFs o fotos convertidas a PDF Carta.
								</div>
							{/if}
						</div>
					{/if}
				</div>
			</main>
		</div>
		{/if}
	{/if}
</div>

<NuevoTramiteModal
	open={modalNuevoOpen}
	saving={creatingTramite}
	{configMaestra}
	on:close={() => (modalNuevoOpen = false)}
	on:submit={handleCreateTramite}
/>

<ConfiguracionMaestraModal
	open={modalConfigMaestraOpen}
	{configMaestra}
	saving={savingConfigMaestra}
	on:close={() => (modalConfigMaestraOpen = false)}
	on:save={handleSaveConfigMaestra}
	on:resetSeed={handleResetConfigMaestra}
/>

<TramiteWhatsAppModal
	open={waModalOpen}
	tramite={selectedTramite}
	interviniente={waModalInterviniente}
	requisitosPendientes={evaluacionActual
		? evaluacionActual.requisitos
				.filter((r) => !r.completado && !r.noAplica)
				.map((r) => ({ concepto: r.concepto, parte: r.parte }))
		: []}
	on:close={() => {
		waModalOpen = false;
		waModalInterviniente = null;
	}}
	on:sent={(e) => {
		showToast(
			e.detail.delivery === 'zernio_api'
				? 'WhatsApp enviado vía Zernio y registrado en Bitácora'
				: 'Envío manual registrado en Bitácora'
		);
	}}
/>

<style>
	.page-container {
		width: 100%;
		max-width: 1380px;
		margin: 0 auto;
		padding: 1.5rem 1rem 3rem;
		min-height: 85vh;
	}

	.toast {
		position: fixed;
		bottom: 24px;
		right: 24px;
		background: #10b981;
		color: #ffffff;
		padding: 0.75rem 1.25rem;
		border-radius: 8px;
		font-weight: 600;
		font-size: 0.88rem;
		box-shadow: 0 4px 15px rgba(0, 0, 0, 0.3);
		z-index: 9999;
	}

	.module-header {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		margin-bottom: 1.4rem;
		gap: 1.25rem;
		flex-wrap: wrap;
	}

	.badge-row {
		display: flex;
		align-items: center;
		gap: 0.55rem;
		flex-wrap: wrap;
		margin-bottom: 0.45rem;
	}

	.badge-tag {
		font-size: 0.72rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		padding: 0.22rem 0.6rem;
		border-radius: 6px;
		background: rgba(99, 102, 241, 0.15);
		color: #818cf8;
	}

	.sync-badge {
		font-size: 0.72rem;
		font-weight: 700;
		padding: 0.22rem 0.6rem;
		border-radius: 6px;
	}

	.sync-badge.conectado {
		background: rgba(16, 185, 129, 0.14);
		color: #10b981;
	}

	.sync-badge.cargando {
		background: rgba(56, 189, 248, 0.14);
		color: #38bdf8;
	}

	.sync-badge.solo_local {
		background: rgba(245, 158, 11, 0.15);
		color: #f59e0b;
	}

	h1 {
		font-size: 1.75rem;
		font-weight: 700;
		color: var(--text-1);
		margin-bottom: 0.25rem;
	}

	.subtitle {
		font-size: 0.9rem;
		color: var(--text-muted);
		max-width: 760px;
	}

	.warning-strip {
		margin-top: 0.5rem;
		font-size: 0.78rem;
		padding: 0.4rem 0.7rem;
		border-radius: 7px;
		background: rgba(245, 158, 11, 0.12);
		border: 1px solid rgba(245, 158, 11, 0.35);
		color: #f59e0b;
	}

	.header-actions {
		display: flex;
		gap: 0.65rem;
		align-items: center;
	}

	.btn-primary,
	.btn-primary-sm {
		background: #6366f1;
		color: #ffffff;
		border: none;
		padding: 0.6rem 1.1rem;
		border-radius: 8px;
		font-weight: 600;
		font-size: 0.86rem;
		cursor: pointer;
	}

	.btn-primary-sm {
		padding: 0.45rem 0.9rem;
		font-size: 0.8rem;
	}

	.btn-primary:hover,
	.btn-primary-sm:hover {
		background: #4f46e5;
	}

	.btn-refresh,
	.btn-settings-gear {
		background: var(--surface-card);
		color: var(--text-1);
		border: 1px solid var(--border);
		padding: 0.6rem 1rem;
		border-radius: 8px;
		font-weight: 500;
		font-size: 0.86rem;
		cursor: pointer;
		transition: all 0.2s ease;
	}

	.btn-settings-gear:hover {
		border-color: #6366f1;
		color: #a5b4fc;
		background: rgba(99, 102, 241, 0.12);
	}

	.controls-bar {
		display: flex;
		justify-content: space-between;
		align-items: center;
		margin-bottom: 1.35rem;
		gap: 1rem;
		flex-wrap: wrap;
	}

	.search-box {
		display: flex;
		align-items: center;
		background: var(--surface-1);
		border: 1px solid var(--border);
		border-radius: 10px;
		padding: 0.5rem 0.9rem;
		width: 100%;
		max-width: 460px;
		gap: 0.5rem;
	}

	.search-box input {
		border: none;
		outline: none;
		background: transparent;
		color: var(--text-1);
		width: 100%;
		font-size: 0.88rem;
	}

	.stats-pills {
		display: flex;
		gap: 0.65rem;
		flex-wrap: wrap;
	}

	.stat-pill {
		display: flex;
		align-items: center;
		gap: 0.45rem;
		padding: 0.42rem 0.8rem;
		border-radius: 8px;
		background: var(--surface-1);
		border: 1px solid var(--border);
		font-size: 0.8rem;
	}

	.stat-pill.active {
		border-color: #6366f1;
		background: rgba(99, 102, 241, 0.08);
	}

	.stat-num {
		font-weight: 700;
		color: var(--text-1);
	}

	.stat-lbl {
		color: var(--text-muted);
	}

	/* ==========================================================================
	   VISTA DE INICIO (SÓLO LAS TARJETAS DE TRÁMITES)
	   ========================================================================== */

	.inicio-tramites-section {
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
		width: 100%;
	}

	.inicio-header-row {
		display: flex;
		justify-content: space-between;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.75rem;
		padding-bottom: 0.5rem;
		border-bottom: 1px solid var(--border);
	}

	.inicio-title-col h2 {
		font-size: 1.15rem;
		font-weight: 700;
		color: var(--text-1);
		margin-bottom: 0.2rem;
	}

	.inicio-desc {
		font-size: 0.82rem;
		color: var(--text-muted);
	}

	.badge-count-inicio {
		background: rgba(99, 102, 241, 0.15);
		color: #818cf8;
		border: 1px solid rgba(99, 102, 241, 0.35);
		font-size: 0.78rem;
		font-weight: 700;
		padding: 0.25rem 0.7rem;
		border-radius: 20px;
	}

	.tramites-cards-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
		gap: 1.25rem;
		align-items: stretch;
	}

	@media (max-width: 640px) {
		.tramites-cards-grid {
			grid-template-columns: 1fr;
		}
	}

	.tramite-card {
		width: 100%;
		text-align: left;
		padding: 1.15rem;
		border-radius: 10px;
		border: 1px solid var(--border);
		background: var(--surface-card);
		cursor: pointer;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
		box-sizing: border-box;
		transition: transform 0.25s cubic-bezier(0.4, 0, 0.2, 1),
					box-shadow 0.25s cubic-bezier(0.4, 0, 0.2, 1),
					background 0.25s cubic-bezier(0.4, 0, 0.2, 1),
					border-color 0.25s cubic-bezier(0.4, 0, 0.2, 1);
	}

	.tramite-card:hover {
		border-color: #6366f1;
		transform: translateY(-5px);
		box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
		background: var(--surface-card-hover, rgb(76, 76, 76));
	}

	.card-top {
		display: flex;
		justify-content: space-between;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.5rem;
		margin-bottom: 0.45rem;
	}

	.folder-name {
		font-weight: 700;
		font-size: 1rem;
		color: var(--text-1);
	}

	.badge-credit {
		font-size: 0.7rem;
		font-weight: 600;
		color: #38bdf8;
		background: rgba(56, 189, 248, 0.14);
		padding: 0.2rem 0.5rem;
		border-radius: 6px;
		white-space: nowrap;
	}

	.property-line,
	.parties-line {
		font-size: 0.8rem;
		color: var(--text-muted);
		margin-bottom: 0.3rem;
		display: flex;
		gap: 0.35rem;
		flex-wrap: wrap;
	}

	/* MÉTRICAS: LOS 3 PORCENTAJES */
	.card-metrics-box {
		margin: 0.85rem 0;
		padding: 0.75rem 0.85rem;
		border-radius: 8px;
		background: rgba(0, 0, 0, 0.22);
		border: 1px solid rgba(255, 255, 255, 0.06);
		display: flex;
		flex-direction: column;
		gap: 0.65rem;
	}

	.metric-main-item {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}

	.metric-main-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
	}

	.metric-main-title {
		font-size: 0.76rem;
		font-weight: 600;
		color: var(--text-muted);
		text-transform: uppercase;
		letter-spacing: 0.4px;
	}

	.metric-main-pct {
		font-size: 0.88rem;
		font-weight: 700;
		color: #818cf8;
	}

	.metric-main-pct small {
		font-size: 0.72rem;
		color: var(--text-muted);
		font-weight: 500;
	}

	.progress-track {
		width: 100%;
		background: rgba(255, 255, 255, 0.08);
		border-radius: 999px;
		overflow: hidden;
	}

	.main-track {
		height: 6px;
	}

	.sm-track {
		height: 4px;
		margin: 0.25rem 0 0.2rem 0;
	}

	.progress-fill {
		height: 100%;
		border-radius: 999px;
		transition: width 0.4s ease;
	}

	.fill-tramite {
		background: linear-gradient(90deg, #6366f1, #818cf8);
	}

	.fill-docs {
		background: linear-gradient(90deg, #0284c7, #38bdf8);
	}

	.fill-info {
		background: linear-gradient(90deg, #059669, #10b981);
	}

	.metrics-sub-row {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 0.55rem;
	}

	.sub-metric-pill {
		background: rgba(255, 255, 255, 0.03);
		border: 1px solid rgba(255, 255, 255, 0.06);
		border-radius: 6px;
		padding: 0.45rem 0.55rem;
		display: flex;
		flex-direction: column;
	}

	.sub-metric-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
	}

	.sub-metric-tag {
		font-size: 0.72rem;
		font-weight: 600;
		color: var(--text-1);
	}

	.sub-metric-pct {
		font-size: 0.75rem;
		font-weight: 700;
	}

	.docs-pill .sub-metric-pct {
		color: #38bdf8;
	}

	.info-pill .sub-metric-pct {
		color: #10b981;
	}

	.sub-metric-sub {
		font-size: 0.67rem;
		color: var(--text-muted);
	}

	.card-bottom {
		display: flex;
		justify-content: space-between;
		align-items: center;
		border-top: 1px solid var(--border);
		padding-top: 0.6rem;
		margin-top: 0.45rem;
	}

	.price-tag {
		font-weight: 700;
		font-size: 0.96rem;
		color: #10b981;
	}

	.card-action-hint {
		font-size: 0.78rem;
		font-weight: 600;
		color: #6366f1;
		display: flex;
		align-items: center;
		gap: 0.25rem;
		transition: gap 0.2s, color 0.2s;
	}

	.tramite-card:hover .card-action-hint {
		color: #818cf8;
		gap: 0.45rem;
	}

	.empty-state-grid {
		grid-column: 1 / -1;
		text-align: center;
		padding: 3.5rem 1.5rem;
		background: var(--surface-1);
		border: 1px dashed var(--border);
		border-radius: 12px;
	}

	.empty-icon {
		font-size: 2.5rem;
		margin-bottom: 0.75rem;
	}

	.empty-state-grid h3 {
		font-size: 1.1rem;
		font-weight: 700;
		color: var(--text-1);
		margin-bottom: 0.35rem;
	}

	.empty-state-grid p {
		font-size: 0.85rem;
		color: var(--text-muted);
	}

	/* ==========================================================================
	   VISTA DE DETALLE DE EXPEDIENTE (ANCHO COMPLETO)
	   ========================================================================== */

	.detalle-expediente-wrapper {
		display: flex;
		flex-direction: column;
		gap: 1rem;
		width: 100%;
	}

	.detail-navigation-bar {
		display: flex;
		justify-content: space-between;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.75rem;
		padding: 0.75rem 1rem;
		background: var(--surface-1);
		border: 1px solid var(--border);
		border-radius: 10px;
	}

	.btn-back-to-inicio {
		display: inline-flex;
		align-items: center;
		gap: 0.45rem;
		background: rgba(99, 102, 241, 0.12);
		border: 1px solid rgba(99, 102, 241, 0.3);
		color: #818cf8;
		padding: 0.45rem 0.95rem;
		border-radius: 8px;
		font-size: 0.84rem;
		font-weight: 600;
		cursor: pointer;
		transition: all 0.2s ease;
	}

	.btn-back-to-inicio:hover {
		background: #6366f1;
		color: #ffffff;
		transform: translateX(-3px);
	}

	.detail-quick-switch {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}

	.switch-label {
		font-size: 0.8rem;
		color: var(--text-muted);
	}

	.switch-select {
		background: var(--surface-card);
		border: 1px solid var(--border);
		color: var(--text-1);
		padding: 0.35rem 0.65rem;
		border-radius: 6px;
		font-size: 0.82rem;
		cursor: pointer;
	}

	.main-expediente {
		background: var(--surface-1);
		border: 1px solid var(--border);
		border-radius: 12px;
		overflow: hidden;
	}

	.expediente-banner {
		padding: 1.35rem 1.5rem;
		border-bottom: 1px solid var(--border);
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 1.25rem;
		flex-wrap: wrap;
		background: linear-gradient(to right, rgba(99, 102, 241, 0.06), transparent);
	}

	.path-bread {
		font-size: 0.75rem;
		color: var(--text-muted);
		font-family: monospace;
		margin-bottom: 0.2rem;
	}

	.expediente-banner h2 {
		font-size: 1.35rem;
		font-weight: 700;
		color: var(--text-1);
		margin-bottom: 0.2rem;
	}

	.summary-text {
		font-size: 0.86rem;
		color: var(--text-muted);
	}

	.download-action {
		display: flex;
		flex-direction: column;
		align-items: flex-end;
		gap: 0.3rem;
	}

	.btn-download-contract {
		display: inline-flex;
		align-items: center;
		background: #10b981;
		color: #ffffff;
		padding: 0.65rem 1.15rem;
		border-radius: 8px;
		font-weight: 700;
		font-size: 0.86rem;
		text-decoration: none;
	}

	.sub-download {
		font-size: 0.7rem;
		color: var(--text-muted);
	}

	.action-buttons-row {
		display: flex;
		gap: 0.5rem;
	}

	.btn-secondary-sm,
	.btn-danger-sm {
		padding: 0.45rem 0.8rem;
		border-radius: 7px;
		border: 1px solid var(--border);
		background: var(--surface-card);
		color: var(--text-1);
		font-size: 0.78rem;
		font-weight: 600;
		cursor: pointer;
	}

	.btn-danger-sm {
		color: #ef4444;
		border-color: rgba(239, 68, 68, 0.35);
	}

	.tabs-nav {
		display: flex;
		flex-wrap: wrap;
		gap: 0.25rem;
		padding: 0.45rem 1rem 0;
		border-bottom: 1px solid var(--border);
		background: var(--surface-card);
	}

	.tab-btn {
		background: transparent;
		border: none;
		border-bottom: 2px solid transparent;
		padding: 0.65rem 0.72rem;
		font-weight: 600;
		font-size: 0.81rem;
		color: var(--text-muted);
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 0.4rem;
		white-space: nowrap;
	}

	.tab-btn.active {
		color: #6366f1;
		border-bottom-color: #6366f1;
	}

	.badge-alert {
		background: #ef4444;
		color: #ffffff;
		font-size: 0.68rem;
		padding: 0.1rem 0.45rem;
		border-radius: 10px;
	}

	.badge-info-tab {
		background: #f59e0b;
		color: #ffffff;
		font-size: 0.68rem;
		padding: 0.1rem 0.45rem;
		border-radius: 10px;
	}

	.tab-body {
		padding: 1.35rem;
	}

	.active-rules-banner {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 1rem;
		flex-wrap: wrap;
		padding: 0.7rem 0.95rem;
		border-radius: 9px;
		background: rgba(99, 102, 241, 0.08);
		border: 1px solid rgba(99, 102, 241, 0.25);
		margin-bottom: 1rem;
		font-size: 0.8rem;
		color: var(--text-1);
	}

	.btn-link-cfg {
		background: var(--surface-1);
		border: 1px solid #6366f1;
		color: #818cf8;
		padding: 0.35rem 0.7rem;
		border-radius: 7px;
		font-size: 0.76rem;
		font-weight: 700;
		cursor: pointer;
	}

	.cfg-intro-bar {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 1rem;
		flex-wrap: wrap;
		margin-bottom: 1rem;
	}

	.cfg-intro-bar h3 {
		font-size: 1.05rem;
		font-weight: 700;
		color: var(--text-1);
		margin-bottom: 0.15rem;
	}

	.cfg-intro-bar p {
		font-size: 0.8rem;
		color: var(--text-muted);
		margin: 0;
	}

	.grid-2-cols {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 1.15rem;
	}

	.grid-3-cols {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
		gap: 1rem;
	}

	@media (max-width: 800px) {
		.grid-2-cols {
			grid-template-columns: 1fr;
		}
	}

	.detail-card {
		background: var(--surface-card);
		border: 1px solid var(--border);
		border-radius: 10px;
		padding: 1.15rem;
	}

	.detail-card.full-width {
		grid-column: 1 / -1;
	}

	.card-title {
		display: flex;
		justify-content: space-between;
		align-items: center;
		font-weight: 700;
		font-size: 0.92rem;
		margin-bottom: 0.85rem;
		border-bottom: 1px solid var(--border);
		padding-bottom: 0.45rem;
		color: var(--text-1);
	}

	.field-row {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: 0.3rem 0;
		font-size: 0.83rem;
		gap: 0.5rem;
	}

	.field-lbl {
		color: var(--text-muted);
		font-weight: 500;
		font-size: 0.78rem;
	}

	.field-col {
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
		font-size: 0.83rem;
	}

	.code-span {
		font-family: monospace;
		background: rgba(0, 0, 0, 0.18);
		padding: 0.12rem 0.35rem;
		border-radius: 4px;
		font-size: 0.8rem;
	}

	.code-span.highlight {
		color: #38bdf8;
		background: rgba(56, 189, 248, 0.1);
	}

	.sub-party {
		background: rgba(0, 0, 0, 0.1);
		border-radius: 8px;
		padding: 0.7rem;
	}

	.sub-party.mt-2 {
		margin-top: 0.7rem;
	}

	.sub-party-title {
		font-weight: 700;
		font-size: 0.85rem;
		color: #818cf8;
		margin-bottom: 0.35rem;
	}

	.badge-status-green {
		background: rgba(16, 185, 129, 0.15);
		color: #10b981;
		font-size: 0.7rem;
		padding: 0.18rem 0.48rem;
		border-radius: 6px;
		font-weight: 600;
	}

	.badge-status-blue {
		background: rgba(56, 189, 248, 0.15);
		color: #38bdf8;
		font-size: 0.7rem;
		padding: 0.18rem 0.48rem;
		border-radius: 6px;
		font-weight: 600;
	}

	.badge-status-purple {
		background: rgba(168, 85, 247, 0.15);
		color: #c084fc;
		font-size: 0.7rem;
		padding: 0.18rem 0.48rem;
		border-radius: 6px;
		font-weight: 600;
	}

	.equipment-box {
		margin-top: 1rem;
		padding-top: 0.85rem;
		border-top: 1px dashed var(--border);
	}

	.equipment-title {
		font-size: 0.82rem;
		font-weight: 700;
		color: var(--text-1);
		margin-bottom: 0.45rem;
	}

	.equipment-tags {
		display: flex;
		gap: 0.45rem;
		flex-wrap: wrap;
	}

	.eq-tag {
		background: rgba(16, 185, 129, 0.1);
		color: #10b981;
		border: 1px solid rgba(16, 185, 129, 0.25);
		font-size: 0.75rem;
		padding: 0.22rem 0.55rem;
		border-radius: 6px;
	}

	.financial-cards-row {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
		gap: 0.9rem;
	}

	.fin-stat-card {
		background: var(--surface-card);
		border: 1px solid var(--border);
		border-radius: 10px;
		padding: 1.1rem;
	}

	.fin-lbl {
		font-size: 0.78rem;
		color: var(--text-muted);
		font-weight: 600;
	}

	.fin-val {
		font-size: 1.25rem;
		font-weight: 700;
		color: var(--text-1);
		margin: 0.2rem 0;
	}

	.fin-sub {
		font-size: 0.72rem;
		color: var(--text-muted);
	}

	.fin-stat-card.green .fin-val {
		color: #10b981;
	}

	.fin-stat-card.blue .fin-val {
		color: #38bdf8;
	}

	.fin-stat-card.orange .fin-val {
		color: #f59e0b;
	}

	.mt-3 {
		margin-top: 1rem;
	}

	.commission-box {
		background: rgba(0, 0, 0, 0.12);
		border-radius: 8px;
		padding: 0.9rem;
	}

	.box-head {
		font-size: 0.82rem;
		font-weight: 700;
		color: var(--text-muted);
	}

	.box-number {
		font-size: 1.12rem;
		font-weight: 700;
		color: #10b981;
		margin: 0.25rem 0;
	}

	.box-desc {
		font-size: 0.78rem;
		color: var(--text-muted);
		margin: 0;
	}

	.vault-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		margin-bottom: 0.85rem;
	}

	.vault-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
		gap: 0.9rem;
	}

	.doc-card {
		background: var(--surface-card);
		border: 1px solid var(--border);
		border-radius: 8px;
		padding: 0.8rem;
		display: flex;
		align-items: center;
		gap: 0.7rem;
	}

	.doc-icon {
		font-size: 1.4rem;
	}

	.doc-info {
		flex: 1;
		overflow: hidden;
	}

	.doc-name {
		font-size: 0.8rem;
		font-weight: 600;
		color: var(--text-1);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.doc-type {
		font-size: 0.7rem;
		color: var(--text-muted);
	}

	.doc-ok {
		color: #10b981;
		font-weight: 600;
	}

	.btn-download-sm {
		font-size: 0.72rem;
		font-weight: 600;
		color: #818cf8;
		text-decoration: none;
		padding: 0.28rem 0.5rem;
		border: 1px solid rgba(99, 102, 241, 0.35);
		border-radius: 6px;
		white-space: nowrap;
	}

	.empty-vault,
	.empty-state {
		padding: 1.25rem;
		text-align: center;
		font-size: 0.84rem;
		color: var(--text-muted);
		background: var(--surface-card);
		border-radius: 8px;
		border: 1px solid var(--border);
	}
</style>
