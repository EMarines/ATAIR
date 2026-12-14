<script lang="ts">
	import { browser } from '$app/environment';
	import { db, auth } from '$lib/firebase_toggle'; // Import the default export
	import {
		doc,
		deleteDoc,
		updateDoc,
		collection,
		query,
		where,
		getDocs,
		getDocsFromServer,
		writeBatch,
		onSnapshot,
		limit
	} from 'firebase/firestore';
	import { goto } from '$app/navigation';
	import type { Contact, Binnacle, Property } from '$types';
	import {
		contactsStore,
		propertiesStore,
		propertiesEBStore,
		ebColleaguesStore,
		systStatus,
		binnaclesStore,
		property as propertyStore
	} from '$lib/stores/dataStore';
	import { onMount, onDestroy } from 'svelte';
	import { AddToSchedule, CardBinnacle, CardProperty, Search } from '$components';
	import AddContact from '$lib/components/AddContact.svelte';
	import EbColleaguePhoneModal from '$lib/components/EbColleaguePhoneModal.svelte';
	import { notifications } from '$lib/stores/notificationStore';
	import {
		formatDate,
		toComaSep,
		toTele,
		infoToBinnacle,
		findPropertiesForContact,
		sendWhatsApp,
		sortBinnacle,
		getProposalUrl,
		ensureContactInProposalUrl,
		getContactBadgeInfo,
		isPausedProperty,
		isS3Property,
		wasPropertySentToContact,
		isOtherContactType,
		isInvestorContactType
	} from '$lib/functions';
	import { resolvePropertyStatusKey } from '$lib/functions/propertyMatching';
	import {
		getPropertyEBAgeDays,
		moveEBToL1,
		needsEBReconfirmation,
		resolveColleaguePhone,
		returnL1ToEB,
		sendColleagueWhatsApp
	} from '$lib/functions/propertiesEB';
	import { empresa } from '$lib/config/empresa';

	export let data;

	// Declaraciones
	let searchTerm = '';
	let propCheck: Property[] = [];
	let propBinn: Binnacle[] = [];
	let toSend: Property[] = [];
	let sent: Property[] = [];
	let propsStatus = ['Por Enviar', 'Enviadas', 'Todas'];
	let mostBusq = false;
	let showProp = false;
	let isActivated = false;
	let commInpuyBinnacle = '';
	let propToRender: Property[] = [];
	let sortedBinn: Binnacle[] = [];
	let serverBinnacles: Binnacle[] = Array.isArray(data?.initialBinnacles)
		? (data.initialBinnacles as Binnacle[])
		: [];
	let liveToBinnacles: Binnacle[] = [];
	let liveContactIdBinnacles: Binnacle[] = [];
	let hasLiveServerTo = false;
	let hasLiveServerContactId = false;
	let isUpdatingStatus = false;

	function formatShortDate(ms: number | null | undefined): string {
		if (!ms || !Number.isFinite(Number(ms))) return '3 meses';
		return new Date(Number(ms)).toLocaleDateString('es-MX', {
			day: '2-digit',
			month: 'short',
			year: 'numeric'
		});
	}

	async function setContactPauseOrInactive(mode: 'pause_3m' | 'inactive' | 'reactivate') {
		if (!contact?.id || isUpdatingStatus) return;
		isUpdatingStatus = true;
		try {
			const nowMs = Date.now();
			let patch: Record<string, any> = {};
			let binnAction = '';
			let binnComment = '';

			if (mode === 'pause_3m') {
				const reactivateAt = nowMs + 90 * 86_400_000;
				patch = {
					isActive: false,
					inactiveReason: 'pausado',
					pausedAt: nowMs,
					reactivateAt
				};
				binnAction = 'Contacto pausado 3 meses: ';
				binnComment = `Marcado en PAUSA ("de momento no"). Chequeo programado para ${formatShortDate(reactivateAt)}; permanecerá pausado salvo confirmación de reinicio.`;
			} else if (mode === 'inactive') {
				patch = {
					isActive: false,
					inactiveReason: 'no_interesa',
					reactivateAt: null
				};
				binnAction = 'Contacto inactivo definitivo: ';
				binnComment = 'Marcado como inactivo definitivo (ya compró / no le interesa). Sin futuros envíos.';
			} else {
				const currentNorm = String(contact.contactStage || '').toUpperCase();
				const needsStageReset =
					currentNorm.includes('PAUSA') ||
					currentNorm.includes('PAU') ||
					currentNorm.includes('INACTIVO') ||
					currentNorm.startsWith('ETAPA 7') ||
					currentNorm.startsWith('ETAPA 8');
				patch = {
					isActive: true,
					inactiveReason: '',
					pausedAt: null,
					reactivateAt: null,
					lastResponse: nowMs,
					...(needsStageReset ? { contactStage: isInvestorContact ? 'INV' : 'Etapa 2 · Perfilamiento' } : {})
				};
				binnAction = 'Contacto reactivado: ';
				binnComment = 'Confirmó que reinició búsqueda de inmueble. Reactivado en el embudo.';
			}

			await updateDoc(doc(db, 'contacts', contact.id), patch);
			await infoToBinnacle({
				date: nowMs,
				to: contact.id,
				action: binnAction,
				comment: binnComment
			});

			contact = { ...contact, ...patch };
			contactsStore.patchLocal(contact.id, patch);
		} catch (err) {
			console.error('Error actualizando estado del contacto:', err);
			alert('No se pudo actualizar el estado del contacto.');
		} finally {
			isUpdatingStatus = false;
		}
	}

	let deletedBinnacleIds = new Set<string>();
	let unsubscribeContactBinnacles: (() => void)[] = [];
	let activeBinnacleContactId = '';
	let isLoadingBinnacles = serverBinnacles.length === 0;
	let binnacleError = '';
	let toRenBinn: Binnacle[] = [];
	let listToRender: Property[] = [];
	let contacto = {};
	let propFalt = 0;
	let layOut = '';
	let propInterested = 'Por Enviar';
	let sig = 0;
	let msg = '';
	// Nuevas variables para manejar las propiedades enviadas y por enviar
	let alreadySentProperties: Property[] = [];
	let recommendedProperties: Property[] = [];
	let activeContactList: 'L1' | 'L2' = 'L1';
	let includeNotPublishedL1 = true;
	let ebDatePreset: 'all' | '2d' | '7d' | 'over30' = 'all';
	let reconfirmDays = 30;
	let busyEbId = '';
	let phoneModalOpen = false;
	let phoneModalProp: Property | null = null;
	let phoneModalMode: 'wa1' | 'wa2' = 'wa1';

	$: tel = contact?.telephon;
	$: faltanProp = propCheck.length;
	$: properties = $propertiesStore;
	$: propertiesEB = $propertiesEBStore;
	$: binnacles = $binnaclesStore;
	$: property = $propertyStore;

	$: recommendedEBProperties = (() => {
		if (!contact) return [];
		const baseList =
			$systStatus === 'sendProp' && searchTerm.trim().length > 0
				? propertiesEB.filter((p) => {
						const loc = typeof p.location === 'string' ? p.location : p.location?.name || '';
						const hay = `${p.public_id || ''} ${p.title || ''} ${loc} ${p.agencyName || ''} ${p.agentName || ''}`.toLowerCase();
						return hay.includes(searchTerm.trim().toLowerCase());
					})
				: findPropertiesForContact(contact, propertiesEB, { includeNotPublished: true });

		return baseList.filter((prop) => {
			const ageDays = getPropertyEBAgeDays(prop);
			if (ebDatePreset === '2d') return ageDays !== null && ageDays <= 2;
			if (ebDatePreset === '7d') return ageDays !== null && ageDays <= 7;
			if (ebDatePreset === 'over30') return needsEBReconfirmation(prop, reconfirmDays);
			return true;
		});
	})();
	$: isOwnerContact = Boolean(
		!(contact?.typeContact || contact?.contactType || '').toLowerCase().includes('agente') &&
		!(contact?.typeContact || contact?.contactType || '').toLowerCase().includes('constructor') &&
		(
			(contact?.typeContact || contact?.contactType || '').toLowerCase().includes('vendedor') ||
			(contact?.typeContact || contact?.contactType || '').toLowerCase().includes('propietario') ||
			(contact?.typeContact || contact?.contactType || '').toLowerCase().includes('arrendador')
		)
	);
	$: isAgentContact = Boolean(
		(contact?.typeContact || contact?.contactType || '').toLowerCase().includes('agente') ||
		(contact?.typeContact || contact?.contactType || '').toLowerCase().includes('constructor') ||
		(!isOwnerContact && (
			(contact?.procedencia && (contact.procedencia.startsWith('S') || contact.procedencia === 'MH')) ||
			(getContactProcedencia(contact) && getContactProcedencia(contact).startsWith('S'))
		))
	);
	$: isOtherContact = Boolean(
		!isAgentContact &&
		!isOwnerContact &&
		(isOtherContactType(contact?.typeContact || contact?.contactType) ||
			String(contact?.contactStage || '').trim().toUpperCase() === 'NA')
	);
	$: isInvestorContact = Boolean(
		!isAgentContact &&
		!isOwnerContact &&
		!isOtherContact &&
		(isInvestorContactType(contact?.typeContact || contact?.contactType) ||
			String(contact?.contactStage || '').trim().toUpperCase() === 'INV')
	);
	$: isArrendatarioContact = Boolean(
		!isAgentContact && !isOwnerContact && !isOtherContact && !isInvestorContact && (
			(contact?.typeContact || contact?.contactType || '').toLowerCase().includes('arrendatario') ||
			(contact?.typeContact || contact?.contactType || '').toLowerCase().includes('inquilino') ||
			(contact as any)?.tipoOperacion === 'Renta' ||
			(contact as any)?.typeOperation === 'Renta' ||
			(contact?.notes || '').toLowerCase().includes('arrendatario') ||
			(contact?.notes || '').toLowerCase().includes('interesado por un local')
		)
	);

	function getArrendatarioStageLabel(c: Contact): string {
		const s = String(c?.contactStage || '').toUpperCase().trim();
		if (s.includes('A2') || s.includes('SINERGIA') || s === '4' || s === 'ETAPA 4') {
			return 'A2: Búsqueda con Sinergias';
		}
		if (s.includes('A1') || s === '1' || s === 'ETAPA 1') {
			return 'A1: Primer Contacto';
		}
		if (s.startsWith('A')) return s;
		return 'A1: Primer Contacto';
	}
	$: contactBadge = getContactBadgeInfo(contact);

	// Verificar que el contacto tenga un ID válido
	let contactData = data.contact as Contact;
	let contact: Contact;

	// Verificación inmediata del ID del contacto
	if (!contactData || !contactData.id || contactData.id.trim() === '') {
		console.error('Error crítico: Contacto cargado sin ID válido', contactData);
		// Redirigir a la lista de contactos si el ID no es válido
		goto('/contacts');
	} else {
		// Solo asignar el contacto si tiene un ID válido
		contact = contactData;
	}

	// Verificación reactiva para sincronizar contacto al navegar entre fichas
	$: if (data?.contact?.id && data.contact.id !== contact?.id) {
		contact = data.contact as Contact;
		serverBinnacles = Array.isArray(data?.initialBinnacles)
			? (data.initialBinnacles as Binnacle[])
			: [];
		liveToBinnacles = [];
		liveContactIdBinnacles = [];
		hasLiveServerTo = false;
		hasLiveServerContactId = false;
		deletedBinnacleIds = new Set<string>();
		isLoadingBinnacles = serverBinnacles.length === 0;
		binnacleError = '';
		contBinn();
	}

	// Verificación reactiva para asegurar que el contacto tenga un ID válido
	$: if (contact && (!contact.id || contact.id.trim() === '')) {
		console.error('Error: Contacto cargado sin ID válido', contact);
		goto('/contacts');
	}

	// Helper para obtener procedencia (S1, S2, S3, MH)
	function getContactProcedencia(c: Contact): string {
		if (c?.procedencia) return c.procedencia;
		const raw = `${c?.notes || ''} ${c?.comContact || ''}`;
		if (raw.includes('(S1)') || raw.includes('Sinergia 1')) return 'S1';
		if (raw.includes('(S2)') || raw.includes('Sinergia 2')) return 'S2';
		if (raw.includes('(S3)') || raw.includes('Sinergia 3')) return 'S3';
		if (raw.includes('Match Home') || raw.includes('(MH)')) return 'MH';
		return '';
	}

	// Helper para limpiar texto de notas y no repetir procedencia ni notas duplicadas
	function getCleanContactNotes(c: Contact): string {
		const raw = (c?.notes || c?.comContact || '').trim();
		if (!raw) return '';
		const cleaned = raw
			.replace(/Agente Inmobiliario\s*·?\s*/gi, '')
			.replace(/Sinergia\s*\d\s*\([A-Z0-9]+\)/gi, '')
			.replace(/^Notas:\s*/gi, '')
			.trim();
		return cleaned;
	}

	// Función para mostrar/ocultar la búsqueda
	const mostSearch = () => {
		mostBusq = !mostBusq;
	};

	// Cancel Button ""start""
	function onCancel() {
		propertyStore.set(null);
		$systStatus = '';
		goto('/contacts');
	}

	// Cambia systStatus al escribir en Text Area
	function textAreaComm() {
		$systStatus = 'sendComm';
		propCheck = [];
	}

	// CRUD edit and delete
	// Edit contact
	function editContact() {
		$systStatus = 'editContact';
		layOut = '';
	}

	// 🔥 NUEVA: Función para eliminar contacto de Google Contacts
	async function deleteContactFromGoogle(contactData: Contact) {
		if (!contactData.googleContactId) {
			console.log('⚠️ No se puede eliminar de Google: contacto sin googleContactId');
			return;
		}

		console.log('🗑️ ELIMINANDO contacto de Google Contacts:', contactData.googleContactId);

		const webhookUrlProd =
			'https://n8n-n8n.wjj5il.easypanel.host/webhook/delete-contact/12c11a13-4b9f-416e-99c7-7e9cb5806fd5';
		const webhookUrlTest =
			'https://n8n-n8n.wjj5il.easypanel.host/webhook-test/delete-contact/12c11a13-4b9f-416e-99c7-7e9cb5806fd5';
		const useTestMode = false;
		const webhookUrl = useTestMode ? webhookUrlTest : webhookUrlProd;

		const deletePackage = {
			googleContactId: contactData.googleContactId,
			contact: {
				id: contactData.id,
				name: contactData.name,
				lastname: contactData.lastname
			},
			metadata: {
				timestamp: Date.now(),
				action: 'DELETE_CONTACT',
				source: 'ATAIR_APP'
			}
		};

		try {
			const response = await fetch(webhookUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(deletePackage),
				mode: 'cors'
			});

			if (response.ok) {
				console.log('✅ Contacto eliminado de Google Contacts');
			} else {
				console.log('⚠️ Error al eliminar de Google Contacts - Status:', response.status);
			}
		} catch (error) {
			console.error('❌ Error eliminando contacto de Google:', error);
		}
	}

	// Delete contact con borrado en cascada (Bitácoras + Tareas + Google Contacts)
	async function deleContact(contactId: string) {
		if (!contactId || contactId.trim() === '') {
			console.error('No se puede eliminar: ID de contacto no disponible o vacío');
			alert('Error: No se puede eliminar el contacto porque el ID no es válido');
			return;
		}

		if (confirm('¿Deseas eliminar definitivamente al contacto y todo su historial de bitácora?')) {
			try {
				// 1. Eliminar de Google Contacts si tiene googleContactId
				if (contact && contact.googleContactId) {
					console.log('🔄 Eliminando de Google Contacts primero...');
					await deleteContactFromGoogle(contact);
				}

				// 2. Buscar bitácoras asociadas al contacto (campo 'to' o 'contactId')
				console.log(`🔍 Buscando historial asociado al contacto ${contactId}...`);
				const binnRef = collection(db, 'binnacles');
				const [snapTo, snapContactId] = await Promise.all([
					getDocs(query(binnRef, where('to', '==', contactId))),
					getDocs(query(binnRef, where('contactId', '==', contactId)))
				]);

				// 3. Buscar tareas asociadas (todos)
				const todosRef = collection(db, 'todos');
				const snapTodos = await getDocs(query(todosRef, where('contactId', '==', contactId)));

				const binnacleDocs = new Map();
				snapTo.docs.forEach((d) => binnacleDocs.set(d.id, d.ref));
				snapContactId.docs.forEach((d) => binnacleDocs.set(d.id, d.ref));

				console.log(`🧹 Eliminando en cascada: 1 contacto, ${binnacleDocs.size} bitácoras, ${snapTodos.size} tareas`);

				// 4. Batch delete (en bloques de hasta 400 por límite de Firestore)
				const allRefsToDelete = [
					doc(db, 'contacts', contactId),
					...Array.from(binnacleDocs.values()),
					...snapTodos.docs.map((d) => d.ref)
				];

				const CHUNK_SIZE = 400;
				for (let i = 0; i < allRefsToDelete.length; i += CHUNK_SIZE) {
					const chunk = allRefsToDelete.slice(i, i + CHUNK_SIZE);
					const batch = writeBatch(db);
					chunk.forEach((ref) => batch.delete(ref));
					await batch.commit();
				}

				console.log('✅ Contacto y su historial eliminados completamente (Firebase + Google)');
				goto('/contacts');
			} catch (error) {
				console.error('Error al eliminar el contacto y su historial:', error);
				alert('Error al eliminar el contacto: ' + error);
			}
		}
	}

	// Muestra las propiedades que le podrían intesar
	function filtProp() {
		// Obtener todas las propiedades recomendadas para este contacto (incluyendo No publicadas de L1 si el toggle está activo)
		propToRender = findPropertiesForContact(contact, properties, {
			includeNotPublished: includeNotPublishedL1
		});

		// Filtrar las propiedades que ya fueron enviadas (bitácora + sendedProperties)
		alreadySentProperties = properties.filter((prop) =>
			wasPropertySentToContact(prop, contact, sortedBinn)
		);

		// Ordenar las propiedades enviadas de la más reciente a la más antigua
		alreadySentProperties = orderSentPropertiesByDate(alreadySentProperties);

		// Filtrar propiedades recomendadas quitando las ya enviadas
		recommendedProperties = propToRender.filter(
			(prop) => !wasPropertySentToContact(prop, contact, sortedBinn)
		);

		showProp = true;
		layOut = 'sendProps';
	}

	async function handleContactColleagueWA(prop: Property, mode: 'wa1' | 'wa2') {
		const savedPhone = resolveColleaguePhone(prop, $ebColleaguesStore);
		if (!savedPhone) {
			phoneModalProp = prop;
			phoneModalMode = mode;
			phoneModalOpen = true;
			return;
		}
		try {
			await sendColleagueWhatsApp(prop, mode, savedPhone);
			notifications.success(
				mode === 'wa1'
					? `📲 WhatsApp de autorización abierto (${prop.agencyName || 'colega'}).`
					: `📲 WhatsApp de reconfirmación (> ${reconfirmDays}d) abierto.`,
				4500
			);
		} catch (err: any) {
			notifications.error(err?.message || 'Error al abrir WhatsApp.', 5000);
		}
	}

	async function handleMoveContactEBToL1(prop: Property) {
		const id = String(prop.public_id || prop.id || '');
		if (!id || busyEbId) return;
		busyEbId = id;
		try {
			await moveEBToL1(prop);
			includeNotPublishedL1 = true;
			notifications.success(
				`✅ ${id} pasó a L1 (No publicada). Cambia a L1 para enviársela 1 a 1 a ${contact.name}.`,
				5500
			);
			setTimeout(() => {
				if (layOut === 'sendProps') filtProp();
				else if (layOut === 'sendProp') searProp();
			}, 250);
		} catch (err: any) {
			notifications.error(err?.message || 'No se pudo pasar a L1.', 5000);
		} finally {
			busyEbId = '';
		}
	}

	async function handleReturnContactL1ToEB(prop: Property) {
		const id = String(prop.public_id || prop.id || '');
		if (!id || busyEbId) return;
		busyEbId = id;
		try {
			await returnL1ToEB(prop);
			notifications.info(`↩️ ${id} regresó de L1 a L2.`, 4500);
			setTimeout(() => {
				if (layOut === 'sendProps') filtProp();
				else if (layOut === 'sendProp') searProp();
			}, 250);
		} catch (err: any) {
			notifications.error(err?.message || 'No se pudo regresar a L2.', 5000);
		} finally {
			busyEbId = '';
		}
	}

	function formatShortEbDate(ms: unknown): string {
		const n = Number(ms || 0);
		if (!n) return '';
		return new Date(n).toLocaleDateString('es-MX', { day: '2-digit', month: 'short' });
	}

	// Mostrar Schedule
	function addSchedule() {
		isActivated = true;
	}

	// Cerrar Shedule
	function close() {
		isActivated = false;
	}

	// Search property by name
	function searProp() {
		showProp = true;
		faltanProp = propCheck.length;
		if (searchTerm.length > 0) {
			$systStatus = 'sendProp';
			layOut = 'sendProps'; // Cambiar a sendProps para usar el mismo layout de dos columnas

			// Obtener IDs de propiedades ya enviadas desde la bitácora
			const sentPropertyIds = sortedBinn
				.filter((item) => item.action?.includes('Propiedad enviada'))
				.map((item) => item.comment?.trim())
				.filter(Boolean);

			// Filtrar las propiedades que ya fueron enviadas
			alreadySentProperties = properties.filter((prop) => sentPropertyIds.includes(prop.public_id));

			// Ordenar las propiedades enviadas de la más reciente a la más antigua
			alreadySentProperties = orderSentPropertiesByDate(alreadySentProperties);

			// Filtrar propiedades según término de búsqueda
			recommendedProperties = properties.filter((propety) => {
				// Buscar según el término de búsqueda
				let contInfo = (
					propety.public_id +
					' ' +
					propety.title +
					' ' +
					propety.location
				).toLowerCase();
				const statusKey = resolvePropertyStatusKey(propety);
				const allowedStatus = !isPausedProperty(propety) || (includeNotPublishedL1 && statusKey === 'not_published');
				return (
					allowedStatus &&
					contInfo.includes(searchTerm.toLowerCase()) &&
					!sentPropertyIds.includes(propety.public_id)
				);
			});

			console.log('Propiedades encontradas en búsqueda:', recommendedProperties.length);
			console.log('Propiedades ya enviadas:', alreadySentProperties.length);

			propToRender = [...recommendedProperties, ...alreadySentProperties];
			return propToRender;
		}
	}

	// Cambia el systStatus al escojer una propiedad o varias propiedades
	function sendPropF() {
		$systStatus = 'sendProps';
		commInpuyBinnacle = '';
	}

	// Selecciona Mensaje para WA
	async function selMsgWA() {
		// Envía la propiedad y datos de contacto en UN SOLO mensaje (Alta de Contacto)
		if ($systStatus === 'addContact') {
			let binnacle: Binnacle = {
				date: Date.now(),
				comment: `${contact.name} ${contact.lastname}`.trim(),
				to: contact.id,
				action: 'Se agregó a: '
			};
			infoToBinnacle(binnacle);

			msg = commInpuyBinnacle;
			if (msg && msg.trim()) {
				sendWhatsApp(tel, msg);
			}

			const propId = property?.public_id || contact.propCont || '';
			if (propId) {
				binnacle = {
					date: Date.now(),
					comment: propId,
					to: contact.id,
					action: 'Propiedad enviada: '
				};
				infoToBinnacle(binnacle);
			}

			$systStatus = '';
			commInpuyBinnacle = '';
			msg = '';
			propertyStore.set(null);
			contBinn();
			// Envía por WA lo que está en TextArea y guarda la bitácora
		} else if ($systStatus === 'sendComm') {
			if (!commInpuyBinnacle || !commInpuyBinnacle.trim()) {
				return;
			}
			msg = commInpuyBinnacle;
			sendWhatsApp(tel, msg);
			$systStatus = '';
			let binnacle: Binnacle = {
				date: Date.now(),
				comment: commInpuyBinnacle,
				to: contact.id,
				action: 'WhatsApp enviado: '
			};
			infoToBinnacle(binnacle);
			commInpuyBinnacle = '';
			propertyStore.set(null);
			contBinn();
		} else if ($systStatus === 'sendProps') {
			if (!propCheck || propCheck.length === 0 || !propCheck[sig]) {
				return;
			}
			faltanProp = propCheck.length - (sig + 1);
			let msg =
				propCheck[sig] && propCheck[sig].public_id
					? getProposalUrl(propCheck[sig].public_id, contact)
					: (propCheck[sig]?.public_url || 'No hay URL pública disponible para esta propiedad');
			if (isS3Property(propCheck[sig])) {
				msg += '\n\nNota: esta propiedad es de un compañero con quien hacemos sinergia.';
			}
			sendWhatsApp(tel, msg);

			const sentPropertyId =
				propCheck[sig] && propCheck[sig].public_id ? propCheck[sig].public_id : 'Sin ID público';

			let binnacle = {
				date: Date.now(),
				comment: sentPropertyId,
				to: contact.id,
				action: 'Propiedad enviada: '
			};
			infoToBinnacle(binnacle);

			// Actualizar las listas de propiedades
			if (propCheck[sig] && propCheck[sig].public_id) {
				// Mover la propiedad de recommendedProperties a alreadySentProperties
				const sentProperty = propCheck[sig];
				// Agregar a propiedades enviadas si no está ya
				if (!alreadySentProperties.some((prop) => prop.public_id === sentProperty.public_id)) {
					// Insertar al principio del array (no al final) para que aparezca como la más reciente
					alreadySentProperties = [sentProperty, ...alreadySentProperties];
				}
				// Quitar de propiedades recomendadas
				recommendedProperties = recommendedProperties.filter(
					(prop) => prop.public_id !== sentProperty.public_id
				);
			}

			if (propCheck.length === sig + 1) {
				setTimeout(function () {
					$systStatus = '';
					propCheck = [];
					showProp = false;
					sig = 0;
					faltanProp = 0;
					propertyStore.set(null);
					// Actualizar propToRender para mantener consistencia
					propToRender = [...recommendedProperties, ...alreadySentProperties];
					return;
				}, 2500);
			}
			sig++;
		} else {
			// Caso por defecto: Si hay contenido escrito en commInpuyBinnacle, enviarlo
			if (commInpuyBinnacle && commInpuyBinnacle.trim() !== '') {
				msg = commInpuyBinnacle;
				sendWhatsApp(tel, msg);
				let binnacle: Binnacle = {
					date: Date.now(),
					comment: commInpuyBinnacle,
					to: contact.id,
					action: 'WhatsApp enviado: '
				};
				infoToBinnacle(binnacle);
				commInpuyBinnacle = '';
				propertyStore.set(null);
				contBinn();
			}
		}
		// Borra la información del envío
		if ($systStatus !== 'sendProps') {
			msg = '';
			propCheck = [];
			commInpuyBinnacle = '';
			searchTerm = '';
			$systStatus = '';
			propertyStore.set(null);
			// Actualizar la bitácora para reflejar los cambios
			contBinn();

			// Actualizar las listas de propiedades si estamos en la vista de propiedades
			if (layOut === 'sendProps' || layOut === 'sendProp') {
				// Obtener IDs de propiedades ya enviadas desde la bitácora actualizada
				const sentPropertyIds = sortedBinn
					.filter((item) => item.action?.includes('Propiedad enviada'))
					.map((item) => item.comment?.trim())
					.filter(Boolean);

				// Actualizar las listas basadas en la bitácora actualizada
				alreadySentProperties = properties.filter((prop) =>
					sentPropertyIds.includes(prop.public_id)
				);

				// Ordenar las propiedades enviadas de la más reciente a la más antigua
				alreadySentProperties = orderSentPropertiesByDate(alreadySentProperties);

				recommendedProperties = propToRender.filter(
					(prop) => !sentPropertyIds.includes(prop.public_id)
				);
			}
		}
	}

	function cleanupContactBinnaclesListeners() {
		for (const unsub of unsubscribeContactBinnacles) {
			try {
				unsub();
			} catch {}
		}
		unsubscribeContactBinnacles = [];
	}

	function normalizeBinnacleEntry(id: string, raw: Record<string, any>): Binnacle {
		return {
			...raw,
			id,
			comment: String(raw?.comment ?? raw?.commBinnacle ?? raw?.content ?? '')
		} as Binnacle;
	}

	async function fetchContactBinnaclesFromServer(targetContactId: string) {
		if (!browser || !db || !targetContactId) return;
		const binnRef = collection(db, 'binnacles');
		const qTo = query(binnRef, where('to', '==', targetContactId), limit(300));
		const qContactId = query(binnRef, where('contactId', '==', targetContactId), limit(300));

		const fetchQuery = async (q: ReturnType<typeof query>) => {
			try {
				return await getDocsFromServer(q);
			} catch {
				return await getDocs(q);
			}
		};

		try {
			const [snapTo, snapContactId] = await Promise.all([
				fetchQuery(qTo),
				fetchQuery(qContactId)
			]);

			if (activeBinnacleContactId !== targetContactId) return;

			const merged = new Map<string, Binnacle>();
			for (const snap of [snapTo, snapContactId]) {
				for (const docSnap of snap.docs) {
					merged.set(docSnap.id, normalizeBinnacleEntry(docSnap.id, docSnap.data() as Record<string, any>));
				}
			}

			serverBinnacles = Array.from(merged.values());
			binnacleError = '';
			isLoadingBinnacles = false;
			contBinn();
		} catch (err) {
			if (activeBinnacleContactId !== targetContactId) return;
			console.warn('[Contact Binnacle Fetch] Error consultando bitácora desde servidor:', err);
			isLoadingBinnacles = false;
			if (sortedBinn.length === 0) {
				binnacleError = 'No se pudo cargar la bitácora.';
			}
		}
	}

	function startContactBinnaclesListener(targetContactId: string, forceReload = false) {
		if (!browser || !db || !targetContactId) return;
		if (!forceReload && targetContactId === activeBinnacleContactId) return;

		cleanupContactBinnaclesListeners();
		activeBinnacleContactId = targetContactId;
		liveToBinnacles = [];
		liveContactIdBinnacles = [];
		hasLiveServerTo = false;
		hasLiveServerContactId = false;
		binnacleError = '';
		if (serverBinnacles.length === 0) {
			isLoadingBinnacles = true;
		}
		contBinn();

		// 1. Lectura directa al servidor (evita bloqueos de caché IndexedDB multi-pestaña en pestañas secundarias)
		fetchContactBinnaclesFromServer(targetContactId);

		// 2. Suscripciones en tiempo real (campo 'to' y campo alternativo 'contactId')
		const binnRef = collection(db, 'binnacles');
		const unsubTo = onSnapshot(
			query(binnRef, where('to', '==', targetContactId), limit(300)),
			(snapshot) => {
				if (activeBinnacleContactId !== targetContactId) return;
				const fromServer = !snapshot.metadata.fromCache;
				if (fromServer) {
					hasLiveServerTo = true;
					isLoadingBinnacles = false;
				}
				// No sobrescribir ni vaciar resultados ya obtenidos del servidor con una caché local vacía
				if (snapshot.empty && snapshot.metadata.fromCache && serverBinnacles.length > 0) {
					return;
				}
				liveToBinnacles = snapshot.docs.map((docSnap) =>
					normalizeBinnacleEntry(docSnap.id, docSnap.data() as Record<string, any>)
				);
				if (liveToBinnacles.length > 0) {
					isLoadingBinnacles = false;
				}
				contBinn();
			},
			(err) => {
				console.warn('[Contact Binnacle Listener:to] Error consultando bitácora:', err);
			}
		);

		const unsubContactId = onSnapshot(
			query(binnRef, where('contactId', '==', targetContactId), limit(300)),
			(snapshot) => {
				if (activeBinnacleContactId !== targetContactId) return;
				const fromServer = !snapshot.metadata.fromCache;
				if (fromServer) {
					hasLiveServerContactId = true;
					isLoadingBinnacles = false;
				}
				if (snapshot.empty && snapshot.metadata.fromCache && serverBinnacles.length > 0) {
					return;
				}
				liveContactIdBinnacles = snapshot.docs.map((docSnap) =>
					normalizeBinnacleEntry(docSnap.id, docSnap.data() as Record<string, any>)
				);
				if (liveContactIdBinnacles.length > 0) {
					isLoadingBinnacles = false;
				}
				contBinn();
			},
			(err) => {
				console.warn('[Contact Binnacle Listener:contactId] Error consultando bitácora:', err);
			}
		);

		unsubscribeContactBinnacles = [unsubTo, unsubContactId];
	}

	function handleBinnacleDeleted(event: CustomEvent<{ id: string }>) {
		const deletedId = event?.detail?.id;
		if (!deletedId) return;
		deletedBinnacleIds.add(deletedId);
		serverBinnacles = serverBinnacles.filter((item) => item.id !== deletedId);
		liveToBinnacles = liveToBinnacles.filter((item) => item.id !== deletedId);
		liveContactIdBinnacles = liveContactIdBinnacles.filter((item) => item.id !== deletedId);
		contBinn();
	}

	// Busca la bitácora del contacto combinando servidor + listeners dedicados + store global sin duplicados
	function contBinn() {
		if (!contact?.id) return [];
		const mergedMap = new Map<string, Binnacle>();

		const storeItems = Array.isArray($binnaclesStore)
			? $binnaclesStore
					.filter((item) => item.to === contact.id || item.contactId === contact.id)
					.map((item) =>
						item.id ? normalizeBinnacleEntry(item.id, item as Record<string, any>) : item
					)
			: [];

		// Una vez que ambos listeners en vivo confirmaron con servidor, sus datos son la fuente autoritativa
		const includeServerFallback = !(hasLiveServerTo && hasLiveServerContactId);
		const pool: Binnacle[] = [
			...liveToBinnacles,
			...liveContactIdBinnacles,
			...(includeServerFallback ? serverBinnacles : []),
			...storeItems
		];

		for (const item of pool) {
			if (item.id && deletedBinnacleIds.has(item.id)) continue;
			const key =
				item.id || `${item.date || 0}_${item.action || ''}_${(item.comment || '').slice(0, 60)}`;
			if (!mergedMap.has(key)) {
				mergedMap.set(key, item);
			}
		}

		const bitacora = Array.from(mergedMap.values());
		return (sortedBinn = sortBinnacle(bitacora));
	}

	// Render inmediato en SSR o hidratación con los datos precargados
	if (contact?.id) {
		contBinn();
	}

	$: if (browser && contact?.id) {
		startContactBinnaclesListener(contact.id);
	}

	// Mover la llamada dentro de un $: para que se ejecute cuando binnaclesStore esté listo
	$: if ($binnaclesStore) {
		contBinn();
	}

	function handleListToRender(status: string) {
		if (status === 'Por Enviar') {
			listToRender = propToRender.filter((prop) => !sent.includes(prop));
		} else if (status === 'Enviadas') {
			listToRender = sent;
		} else {
			listToRender = propToRender;
		}
	}

	//  Save notes
	async function saveNote() {
		if (!commInpuyBinnacle || !commInpuyBinnacle.trim()) return;
		$systStatus = 'binnAdding';
		const noteText = commInpuyBinnacle.trim();
		commInpuyBinnacle = '';
		let binnacle: Binnacle = {
			date: Date.now(),
			comment: noteText,
			to: contact.id,
			action: 'Nota agregada: '
		};
		await infoToBinnacle(binnacle);
		await fetchContactBinnaclesFromServer(contact.id);
		contBinn();
	}

	onMount(() => {
		// Verificar que el contacto tenga un ID válido
		if (!contact || !contact.id || contact.id.trim() === '') {
			console.error('Error en onMount: Contacto cargado sin ID válido', contact);
			goto('/contacts');
			return;
		}

		// Cargar el mensaje unificado en el textarea
		if ($systStatus === 'addContact') {
			const fullName = `${contact.name || ''} ${contact.lastname || ''}`.trim() || contact.name || '';
			const contactPhone = contact.telephon || '';

			let propUrl = '';
			let activeProp: Property | null = null;
			if (contact.publicUrl) {
				propUrl = ensureContactInProposalUrl(contact.publicUrl, contact);
				activeProp = property;
			} else if (property && (property.public_id || property.public_url)) {
				propUrl = property.public_id
					? getProposalUrl(property.public_id, contact)
					: (property.public_url || '');
				activeProp = property;
			} else {
				const unsubscribe = propertyStore.subscribe((selectedProperty) => {
					if (selectedProperty) {
						activeProp = selectedProperty;
						propUrl = selectedProperty.public_id
							? getProposalUrl(selectedProperty.public_id, contact)
							: (selectedProperty.public_url || '');
					}
				});
				unsubscribe();
			}

			const saludo = contact.name 
				? `Gracias por contactarnos ${contact.name}.` 
				: 'Gracias por contactarnos.';
			const s3Extra = activeProp && isS3Property(activeProp)
				? ' Esta propiedad es de un compañero con quien hacemos sinergia.'
				: '';
			const mensajeNuevoContacto = `${saludo}${s3Extra} Quedo al pendiente para saber que te pareció. Saludos ${empresa.agentName}.`;

			commInpuyBinnacle = propUrl 
				? `${propUrl}\n\n${mensajeNuevoContacto}` 
				: mensajeNuevoContacto;
		}

		// Si después de todo esto el textarea sigue vacío, mostrar un mensaje en la consola
		if (!commInpuyBinnacle) {
			console.log('No se encontró ninguna URL pública para cargar en el textarea');
		}
	});

	onDestroy(() => {
		cleanupContactBinnaclesListeners();
		propertyStore.set(null);
		$systStatus = '';
	});

	// Nueva función para ordenar propiedades enviadas por fecha de envío
	function orderSentPropertiesByDate(sentProperties: Property[]): Property[] {
		if (!sortedBinn || !sentProperties.length) return sentProperties;

		// Crear un mapa de propiedades con su fecha de envío
		const propertyDatesMap = new Map<string, number>();

		// Recorrer la bitácora de más reciente a más antigua para obtener la fecha más reciente
		sortedBinn.forEach((binnacle) => {
			if (binnacle.action?.includes('Propiedad enviada')) {
				const propertyId = binnacle.comment?.trim();
				if (propertyId && !propertyDatesMap.has(propertyId)) {
					propertyDatesMap.set(propertyId, binnacle.date || 0);
				}
			}
		});

		// Ordenar propiedades por fecha de envío (de más reciente a más antigua)
		return [...sentProperties].sort((a, b) => {
			const dateA = propertyDatesMap.get(a.public_id) || 0;
			const dateB = propertyDatesMap.get(b.public_id) || 0;
			return dateB - dateA; // Orden descendente por fecha
		});
	}

	console.log('systStatus', $systStatus);
</script>

<!-- Contact Data -->
<div class="container">
	{#if $systStatus === 'editContact'}
		<AddContact
			existingContact={contact}
			on:cancel={() => ($systStatus = '')}
			on:success={(event) => {
				$systStatus = '';
				// Actualiza el contacto con los datos recién editados
				contact = event.detail.contact;
				// También actualiza el store de contactos si es necesario
				const updatedContacts = $contactsStore.map((c) => (c.id === contact.id ? contact : c));
				contactsStore.set(updatedContacts);
			}}
		/>
	{:else}
		<div class="mainContainer">
			<div class="leftContainer">
				<!-- Heaer -->
				<div class="data__container">
					<div class="left__title">
						<h1 class="name" title="{contact.name} {contact.lastname}">
							{contact.name}
							{contact.lastname}
						</h1>
					</div>
					<div class="rigth__title">
						<span>Alta el: {formatDate(contact.createdAt)}</span>
						<span class="stage-info">
							<div
								class="stage-indicator-badge"
								title={contactBadge.tooltip}
								style="
									width: 32px;
									height: 32px;
									border-radius: {contactBadge.shape === 'square' ? '6px' : '50%'};
									background-color: {contactBadge.color};
									display: inline-flex;
									align-items: center;
									justify-content: center;
									color: white;
									font-weight: 700;
									font-family: 'Segoe UI', Arial, sans-serif;
									font-size: {contactBadge.text.length >= 3 ? '0.66rem' : '0.82rem'};
									letter-spacing: {contactBadge.text.length >= 3 ? '0px' : '0.5px'};
									box-shadow: 0 2px 6px rgba(0,0,0,0.35);
									border: 2px solid white;
									flex-shrink: 0;
								"
							>
								{contactBadge.text}
							</div>
						</span>
					</div>
				</div>

				{#if contact.isActive === false}
					<div class="status-banner" class:status-banner--paused={contact.inactiveReason === 'pausado'}>
						<div class="status-banner__text">
							{#if contact.inactiveReason === 'pausado'}
								<strong>⏸️ Contacto en PAUSA ("de momento no")</strong>
								<span>Próximo chequeo: {formatShortDate(contact.reactivateAt)} (seguirá pausado salvo que confirme reinicio).</span>
							{:else}
								<strong>🚫 Contacto INACTIVO definitivo</strong>
								<span>Excluido de Copiloto, sinergias y difusiones.</span>
							{/if}
						</div>
						<div class="status-banner__actions">
							<button
								type="button"
								class="status-btn status-btn--reactivate"
								disabled={isUpdatingStatus}
								on:click={() => setContactPauseOrInactive('reactivate')}
							>
								✅ Reinició búsqueda
							</button>
							{#if contact.inactiveReason === 'pausado'}
								<button
									type="button"
									class="status-btn status-btn--inactive"
									disabled={isUpdatingStatus}
									on:click={() => setContactPauseOrInactive('inactive')}
								>
									🚫 Inactivo definitivo
								</button>
							{/if}
						</div>
					</div>
				{/if}

				{#if getCleanContactNotes(contact) || ((isAgentContact || isOtherContact) && (contact.company || contact.inmobiliaria || contact.operationalRole))}
					<div class="notes">
						{#if isOtherContact}
							{@const cleanNotes = getCleanContactNotes(contact)}
							{@const otherMeta = [contact.operationalRole, contact.company || contact.inmobiliaria].filter(Boolean).join(' · ')}
							<span>
								🗂️ {otherMeta}{otherMeta && cleanNotes && cleanNotes.toLowerCase() !== String(contact.operationalRole || '').trim().toLowerCase() ? ` — ${cleanNotes}` : (!otherMeta ? cleanNotes : '')}
							</span>
						{:else}
							<span>{isAgentContact ? 'Empresa:' : 'Notas:'} {getCleanContactNotes(contact) || contact.company || contact.inmobiliaria}</span>
						{/if}
					</div>
				{/if}

				<div class="cont__contact">
					<span>Contactar en:</span>
					{#if contact.telephon}
						<span>Tel: {toTele(contact.telephon)}</span>
					{/if}
					{#if contact.email}
						<span>Email: {contact.email}</span>
					{/if}
				</div>

				<div class="features__search">
					{#if contact.budget}
						<span>Presupuesto $ {toComaSep(Number(contact.budget))}.</span>
					{:else}
						<span>Rango: {contact.rangeProp}</span>
					{/if}

					{#if contact.numBeds}
						<span>{contact.numBeds} <i class="fa-solid fa-bed to__show"></i></span>
					{/if}
					{#if contact.numBaths}
						<span>{contact.numBaths} <i class="fa-solid fa-bath to__show"></i></span>
					{/if}
					{#if contact.halfBathroom}
						<span>{contact.halfBathroom} <i class="fa-solid fa-toilet to__show"></i></span>
					{/if}
					{#if contact.numParks}
						<span>{contact.numParks} <i class="fa-solid fa-car-rear to__show"></i></span>
					{/if}

					<div>
						{#if contact.locaProperty}
							<span title={contact.locaProperty.toString().replaceAll(',', ', ')}>
								<i class="fa-sharp fa-regular fa-compass to__showR"></i>
								{contact.locaProperty.toString().replaceAll(',', ', ')}
							</span>
						{/if}
						{#if contact.tagsProperty}
							<span
								title={contact.tagsProperty.toString().replaceAll('_', ' ').replaceAll(',', ', ')}
								><i class="fa-solid fa-tags to__showR"></i>
								{contact.tagsProperty.toString().replaceAll('_', ' ').replaceAll(',', ', ')}
							</span>
						{/if}
					</div>
				</div>

				<!-- Buttons schedule, props, prop y return -->
				<div class="btn__actions">
					<div class="icon__actions">
						<button class="btn__common" on:click={addSchedule}
							><i class="fa-solid fa-calendar-days"></i>Agendar</button
						>
						<button class="btn__common" on:click={filtProp}
							><i class="fa-solid fa-house-laptop"></i>Propiedades</button
						>
						<button class="btn__common" on:click={mostSearch}
							><i class="fa-solid fa-house-user"></i>Propiedad</button
						>
						<button class="btn__common" on:click={onCancel}
							><i class="fa-solid fa-rotate-left"></i>Regresar</button
						>
					</div>

					{#if mostBusq}
						<div class="search">
							<Search bind:searchTerm on:input={searProp} on:keydown={() => {}} />
						</div>
					{/if}

					{#if isActivated}
						<AddToSchedule {contact} on:closeIt={close} />
					{/if}

					<!-- Botonies enviar WA o guardar nota para bitácora -->
					<div class="textAreaCont">
						<textarea
							on:change={textAreaComm}
							bind:value={commInpuyBinnacle}
							placeholder="Envia una nota por WhatsApp o guarda un nota"
						></textarea>

						<div class="waSave">
							{#if !!commInpuyBinnacle || $systStatus === 'addContact' || $systStatus === 'msgGratitude' || layOut === 'sendProp'}
								<button class="btn__common btn-whatsapp" on:click={selMsgWA}
									><i class="fa-brands fa-square-whatsapp"></i>WhatsApp</button
								>
								<button class="btn__common btn-save" on:click={saveNote}
									><i class="fa-solid fa-floppy-disk"></i>Guardar Info</button
								>
							{/if}
						</div>
					</div>

					<div class="icon__title">
						{#if contact.isActive !== false && !isAgentContact && !isOtherContact}
							<button
								type="button"
								class="status-btn status-btn--pause"
								disabled={isUpdatingStatus}
								on:click={() => setContactPauseOrInactive('pause_3m')}
								title="Pausar búsqueda 3 meses (manda chequeo trimestral sin reactivar hasta confirmación)"
							>
								⏸️ Pausar 3m
							</button>
							<button
								type="button"
								class="status-btn status-btn--inactive"
								disabled={isUpdatingStatus}
								on:click={() => setContactPauseOrInactive('inactive')}
								title="Marcar inactivo definitivo"
							>
								🚫 Inactivo
							</button>
						{/if}
						<i
							on:click={() => {
								editContact();
							}}
							on:keydown={() => {}}
							class="fa-regular fa-pen-to-square action-icon edit-icon"
							role="button"
							tabindex="0"
							aria-label="Edit Contact"
							title="Editar contacto"
						></i>

						<i
							on:click={() => deleContact(contact.id)}
							on:keydown={() => {}}
							class="fa-regular fa-trash-can action-icon delete-icon"
							role="button"
							tabindex="0"
							aria-label="Delete Contact"
							title="Eliminar contacto"
						></i>
					</div>
				</div>
			</div>

			<!-- Bitácora del contacto -->
			{#if !layOut}
				<div class="rigthContainer">
					<h1 class="title">Bitácora</h1>
					<div>
						<div class="schedule">
							{#if isLoadingBinnacles && sortedBinn.length === 0}
								<div class="binnacle-state">Cargando bitácora...</div>
							{:else if binnacleError && sortedBinn.length === 0}
								<div class="binnacle-state binnacle-state--error">
									<span>{binnacleError}</span>
									<button
										type="button"
										class="binnacle-retry-btn"
										on:click={() => startContactBinnaclesListener(contact.id, true)}
									>
										Reintentar
									</button>
								</div>
							{:else if sortedBinn.length === 0}
								<div class="binnacle-state">Sin registros en bitácora aún.</div>
							{:else}
								{#each sortedBinn as binn, i (binn.id || `${binn.date || 0}_${binn.action || ''}_${(binn.comment || '').slice(0, 60)}_${i}`)}
									<CardBinnacle {binn} on:deleted={handleBinnacleDeleted} />
								{/each}
							{/if}
						</div>
					</div>
				</div>
			{/if}
		</div>
	{/if}

	<!-- </div> -->

	<!-- Tarjeta para propiedad -->
	{#if layOut === 'sendProps' || layOut === 'sendProp'}
		<div class="property-section-container">
			<div class="contact-list-switch-bar">
				<div class="list-switch" role="tablist" aria-label="Cambiar entre L1 y L2">
					<button
						type="button"
						role="tab"
						aria-selected={activeContactList === 'L1'}
						class="list-switch-btn"
						class:active={activeContactList === 'L1'}
						on:click={() => (activeContactList = 'L1')}
					>
						L1 · Mis Propiedades ({recommendedProperties.length})
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={activeContactList === 'L2'}
						class="list-switch-btn list-switch-btn--eb"
						class:active={activeContactList === 'L2'}
						on:click={() => (activeContactList = 'L2')}
					>
						L2 · Bolsa EB ({recommendedEBProperties.length})
					</button>
				</div>

				{#if activeContactList === 'L1'}
					<label class="l1-priv-toggle">
						<input
							type="checkbox"
							bind:checked={includeNotPublishedL1}
							on:change={() => {
								if (layOut === 'sendProps') filtProp();
								else if (layOut === 'sendProp') searProp();
							}}
						/>
						<span>Incluir No publicadas (L1 privadas para envío 1 a 1)</span>
					</label>
				{:else}
					<div class="eb-date-presets">
						<button type="button" class="eb-mini-chip" class:active={ebDatePreset === 'all'} on:click={() => (ebDatePreset = 'all')}>Todas</button>
						<button type="button" class="eb-mini-chip" class:active={ebDatePreset === '2d'} on:click={() => (ebDatePreset = '2d')}>2 días</button>
						<button type="button" class="eb-mini-chip" class:active={ebDatePreset === '7d'} on:click={() => (ebDatePreset = '7d')}>7 días</button>
						<button type="button" class="eb-mini-chip" class:active={ebDatePreset === 'over30'} on:click={() => (ebDatePreset = 'over30')}>+{reconfirmDays}d</button>
					</div>
				{/if}
			</div>

			{#if activeContactList === 'L1'}
			<div class="properties-columns">
				<div class="properties-column">
					<div class="title__props">
						<h2 class="title sub">
							{$systStatus === 'sendProp' ? 'Resultados de búsqueda (L1)' : 'Propiedades Recomendadas (L1)'}
							({recommendedProperties.length})
						</h2>
					</div>

					{#if recommendedProperties.length === 0}
						<div class="no-results">
							<p>
								No se encontraron propiedades en L1 {$systStatus === 'sendProp'
									? 'con ese criterio de búsqueda'
									: 'para recomendar'}. Prueba cambiar a <strong>L2 · Bolsa EB</strong> arriba.
							</p>
						</div>
					{:else}
						{#if $systStatus === 'sendProps' || $systStatus === 'sendProp'}
							<div class="buttonSend">
								<button class="buttSendProps" on:click={selMsgWA}>
									<i class="fa-brands fa-square-whatsapp"></i>
									{`Total para enviar ${propCheck.length}. faltan ${faltanProp}`}
								</button>
							</div>
						{/if}

						<div class="cards__container">
							{#each recommendedProperties as property}
								<div class="select__prop-wrap">
									<div class="select__prop">
										<input
											type="checkbox"
											value={property}
											name={property.public_id}
											class="form__propCheck"
											bind:group={propCheck}
											on:click={sendPropF}
										/>
										<CardProperty {property} />
									</div>
									{#if property.fromPropertiesEB}
										<div class="eb-card-footer">
											<span class="eb-card-meta">🏢 {property.agencyName || 'Bolsa EB'}</span>
											<button
												type="button"
												class="eb-act-btn eb-act-return"
												disabled={busyEbId === (property.public_id || property.id)}
												on:click={() => handleReturnContactL1ToEB(property)}
											>
												↩️ Regresar a L2
											</button>
										</div>
									{/if}
								</div>
							{/each}
						</div>
					{/if}
				</div>

				<div class="properties-column">
					<div class="title__props">
						<h2 class="title sub">Propiedades ya enviadas ({alreadySentProperties.length})</h2>
					</div>

					{#if alreadySentProperties.length === 0}
						<div class="no-results">
							<p>Aún no se han enviado propiedades a este contacto.</p>
						</div>
					{:else}
						<div class="cards__container">
							{#each alreadySentProperties as property}
								<div class="select__prop">
									<CardProperty {property} />
								</div>
							{/each}
						</div>
					{/if}
				</div>
			</div>
			{:else}
			<div class="properties-column">
				<div class="title__props">
					<h2 class="title sub">
						L2 · Coincidencias en Bolsa EB ({recommendedEBProperties.length})
					</h2>
					<p class="l2-rule-note">
						Solo se envían propiedades al lead desde L1. Aquí pide autorización al compañero y pásala a L1 como No publicada.
					</p>
				</div>

				{#if recommendedEBProperties.length === 0}
					<div class="no-results">
						<p>No se encontraron coincidencias en L2 (Bolsa EB) para este contacto.</p>
					</div>
				{:else}
					<div class="cards__container">
						{#each recommendedEBProperties as property (property.public_id || property.id)}
							{@const needsReconf = needsEBReconfirmation(property, reconfirmDays)}
							<div class="select__prop-wrap">
								<div class="select__prop" on:click={() => goto(`/property/${encodeURIComponent(property.public_id || property.id || '')}`)} on:keydown={(e) => e.key === 'Enter' && goto(`/property/${encodeURIComponent(property.public_id || property.id || '')}`)} role="button" tabindex="0">
									<CardProperty {property} showEbBadges={true} {reconfirmDays} />
								</div>
								<div class="eb-card-footer">
									<div class="eb-card-meta-row">
										<span class="eb-card-meta">
											🏢 {property.agencyName || 'Inmobiliaria EB'}{property.agentName ? ` · ${property.agentName}` : ''}
										</span>
										{#if property.ebPublishedText}
											<span class="eb-card-date">{property.ebPublishedText}</span>
										{/if}
									</div>
									<div class="eb-card-actions">
										<button
											type="button"
											class="eb-act-btn eb-act-wa"
											on:click={() => handleContactColleagueWA(property, 'wa1')}
										>
											<i class="fa-brands fa-whatsapp"></i>
											{property.waRequestedAtMs ? `WA1 (${formatShortEbDate(property.waRequestedAtMs)})` : 'WA 1'}
										</button>
										{#if needsReconf || property.waRequestedAtMs}
											<button
												type="button"
												class="eb-act-btn"
												class:eb-act-warn={needsReconf}
												on:click={() => handleContactColleagueWA(property, 'wa2')}
											>
												WA 2
											</button>
										{/if}
										{#if property.inL1}
											<button
												type="button"
												class="eb-act-btn eb-act-return"
												disabled={busyEbId === (property.public_id || property.id)}
												on:click={() => handleReturnContactL1ToEB(property)}
											>
												↩️ Regresar L2
											</button>
										{:else}
											<button
												type="button"
												class="eb-act-btn eb-act-l1"
												disabled={busyEbId === (property.public_id || property.id)}
												on:click={() => handleMoveContactEBToL1(property)}
											>
												➡️ Pasar a L1
											</button>
										{/if}
									</div>
								</div>
							</div>
						{/each}
					</div>
				{/if}
			</div>
			{/if}
		</div>
	{/if}
</div>

<EbColleaguePhoneModal
	open={phoneModalOpen}
	property={phoneModalProp}
	mode={phoneModalMode}
	onClose={() => (phoneModalOpen = false)}
/>

<style>
	.mainContainer {
		display: flex;
		flex-direction: row;
		justify-content: center;
		align-items: stretch; /* Cambia de center a stretch para estirar los contenedores */
		gap: 15px;
		flex: 1;
		min-height: 70vh; /* Altura mínima para el contenedor principal */
	}

	.leftContainer,
	.rigthContainer {
		display: flex;
		flex-direction: column;
		margin-top: 10px;
		border: 1px solid #cbd5e1;
		border-radius: 8px;
		box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25);
		background: rgb(56, 56, 56);
		height: 60vh; /* Cambiar a auto para permitir que se ajuste al contenido */
		flex: 1; /* Ambos contenedores crecerán para llenar el espacio disponible */
	}

	.leftContainer {
		width: 60%;
		padding: 0 15px 0 15px;
	}

	.rigthContainer {
		font-size: 0.8rem;
		font-weight: 300;
		line-height: 2rem;
		width: 40%;
		padding: 5px;
		display: flex; /* Asegurar que es flex */
		flex-direction: column;
		overflow-y: auto;
		overflow-x: hidden;
		gap: 10px;
	}

	/* Contenedor para el título y contenido de la bitácora */
	.rigthContainer > div {
		display: flex;
		flex-direction: column;
		flex: 1; /* Ocupar todo el espacio disponible */
	}

	.schedule {
		display: flex;
		flex-direction: column;
		flex: 1; /* Ocupar todo el espacio disponible */
		overflow: visible;
	}

	.binnacle-state {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 8px;
		padding: 24px 12px;
		color: #94a3b8;
		font-size: 0.9rem;
		text-align: center;
	}

	.binnacle-state--error {
		color: #fca5a5;
	}

	.binnacle-retry-btn {
		background: rgba(168, 85, 247, 0.2);
		color: #e9d5ff;
		border: 1px solid rgba(168, 85, 247, 0.45);
		border-radius: 8px;
		padding: 4px 12px;
		font-size: 0.82rem;
		cursor: pointer;
	}

	.binnacle-retry-btn:hover {
		background: rgba(168, 85, 247, 0.35);
	}

	.title {
		display: flex;
		width: 100%;
		justify-content: center;
	}

	.cont__pref {
		display: flex;
		justify-content: space-evenly;
		align-items: center;
		padding: 10px 0 0 0;
	}

	.data__container {
		display: flex;
		flex-direction: row;
		justify-content: center;
		align-items: center;
		width: 100%;
		/* height: 60px; */
		padding: 25px 0 20px 0;
		/* background: green; */
	}

	.left__title {
		display: flex;
		width: 70%;
		height: 60px;
		justify-content: center;
		/* Añadir estas propiedades para truncar el texto */
		overflow: hidden;
		position: relative;
	}

	/* Estilo para el nombre que se truncará */
	.left__title .name {
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		max-width: 100%;
	}

	/* Tooltip que aparece al hacer hover */
	.left__title .name:hover::after {
		content: attr(title);
		position: absolute;
		left: 0;
		top: 100%;
		z-index: 100;
		background-color: var(--surface-2);
		color: var(--text-1);
		padding: 8px;
		border-radius: 4px;
		box-shadow: 0 2px 10px rgba(0, 0, 0, 0.2);
		white-space: normal;
		max-width: 300px;
		font-size: 0.9rem;
	}

	.rigth__title {
		display: flex;
		font-size: 0.8em;
		width: 35%;
		height: 60px;
		justify-content: space-between;
		align-items: center;
	}

	.stage-info {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-weight: 500;
	}

	.status-banner {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 0.65rem;
		padding: 0.65rem 0.9rem;
		margin: 0.5rem 0 0.75rem;
		border-radius: 10px;
		background: rgba(51, 65, 85, 0.16);
		border: 1px solid rgba(100, 116, 139, 0.4);
	}

	.status-banner--paused {
		background: rgba(100, 116, 139, 0.15);
		border-color: rgba(148, 163, 184, 0.55);
	}

	.status-banner__text {
		display: flex;
		flex-direction: column;
		gap: 2px;
		font-size: 0.84rem;
	}

	.status-banner__text span {
		font-size: 0.78rem;
		opacity: 0.85;
	}

	.status-banner__actions {
		display: flex;
		align-items: center;
		gap: 0.45rem;
		flex-wrap: wrap;
	}

	.status-btn {
		border: none;
		border-radius: 7px;
		padding: 0.35rem 0.7rem;
		font-size: 0.78rem;
		font-weight: 700;
		cursor: pointer;
	}

	.status-btn:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}

	.status-btn--pause {
		background: rgba(100, 116, 139, 0.2);
		color: inherit;
		border: 1px solid rgba(100, 116, 139, 0.4);
	}

	.status-btn--inactive {
		background: rgba(239, 68, 68, 0.16);
		color: #dc2626;
		border: 1px solid rgba(239, 68, 68, 0.38);
	}

	.status-btn--reactivate {
		background: #10b981;
		color: #ffffff;
	}

	.agent-role-badge {
		font-size: 0.76rem;
		font-weight: 600;
		padding: 2px 8px;
		border-radius: 6px;
		background: rgba(255, 255, 255, 0.08);
		color: #e2e8f0;
		border: 1px solid rgba(255, 255, 255, 0.15);
	}

	.arrendatario-stage-badge {
		font-size: 0.76rem;
		font-weight: 700;
		padding: 2px 8px;
		border-radius: 6px;
		letter-spacing: 0.03em;
		background: rgba(2, 132, 199, 0.2);
		color: #38bdf8;
		border: 1px solid rgba(2, 132, 199, 0.45);
	}

	.proc-badge {
		font-size: 0.72rem;
		font-weight: 700;
		padding: 2px 7px;
		border-radius: 6px;
		letter-spacing: 0.03em;
		background: rgba(99, 102, 241, 0.2);
		color: #a5b4fc;
		border: 1px solid rgba(99, 102, 241, 0.4);
	}

	.proc-badge.proc-s1 {
		background: rgba(59, 130, 246, 0.2);
		color: #93c5fd;
		border-color: rgba(59, 130, 246, 0.4);
	}

	.proc-badge.proc-s2 {
		background: rgba(168, 85, 247, 0.2);
		color: #d8b4fe;
		border-color: rgba(168, 85, 247, 0.4);
	}

	.proc-badge.proc-s3 {
		background: rgba(236, 72, 153, 0.2);
		color: #f472b6;
		border-color: rgba(236, 72, 153, 0.4);
	}

	.proc-badge.proc-mh {
		background: rgba(16, 185, 129, 0.2);
		color: #6ee7b7;
		border-color: rgba(16, 185, 129, 0.4);
	}

	.icon__title {
		display: flex;
		justify-content: center;
		gap: 20px;
		width: 100%;
		margin-top: 5px;
	}

	.buttonSend {
		display: flex;
		width: 100%;
		padding: 8px;
		justify-content: center;
		align-items: center;
	}

	.buttSendProps {
		display: flex;
		font-size: 1.5rem;
		padding: 2px 15px;
		align-items: center;
		border-radius: 20px;
		background: rgb(57, 255, 47);
		color: rgb(40, 40, 40);
		font-weight: 500;
		box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
	}

	.fa-square-whatsapp {
		color: rgb(56, 56, 56);
	}

	.cards__container {
		display: flex;
		flex-direction: row;
		width: 100%;
		padding: 0;
		margin: 0;
		flex-wrap: wrap;
		gap: 12px; /* Aumentado para dar más espacio entre tarjetas */
		justify-content: center;
	}

	/* Contenedor de la tarjeta con posicionamiento relativo */
	.select__prop {
		position: relative;
		width: 165px;
		height: 165px;
		margin: 0 0 5px 0; /* Añadir margen inferior explícito */
		padding: 0;
		overflow: visible;
	}

	/* Aplicar solo transformación de escala al componente original */
	.select__prop :global(.card__container) {
		transform: scale(0.75);
		transform-origin: top left;
		position: absolute;
		top: 0;
		left: 0;
		width: 220px;
		height: 220px;
		border-radius: 8px;
	}

	/* Ajustes para evitar problemas con hover y asegurar que el borde se vea */
	.select__prop :global(.card__prop) {
		border-radius: 8px; /* Reforzar borde redondeado */
	}

	.select__prop :global(.card__prop:hover) {
		transform: none !important;
	}

	/* Ajuste para el checkbox de selección */
	.form__propCheck {
		position: absolute;
		top: 5px;
		left: 5px;
		z-index: 25;
		width: 15px; /* Ligeramente más grande para mejor usabilidad */
		height: 15px;
	}

	/* Ajustes responsive */
	@media (max-width: 992px) {
		.cards__container {
			gap: 15px; /* Mayor espacio en pantallas medianas */
		}

		.select__prop {
			width: 165px;
			height: 165px;
			margin-bottom: 8px; /* Aumentar margen inferior */
		}
	}

	@media (max-width: 768px) {
		.cards__container {
			justify-content: center;
			gap: 12px 15px; /* Espacio horizontal y vertical separado */
		}

		.select__prop {
			width: 150px;
			height: 150px;
			margin-bottom: 15px; /* Mayor espacio vertical para evitar solapamiento */
		}
	}

	@media (max-width: 480px) {
		.cards__container {
			gap: 10px 15px; /* Espacio horizontal y vertical */
		}

		.select__prop {
			width: calc(50% - 15px); /* 2 tarjetas por fila con margen lateral */
			max-width: 150px;
			min-width: 130px;
			height: 150px;
			margin-bottom: 20px; /* Espacio vertical significativo en móviles */
		}

		/* Ajustar posición para evitar solapamiento en móviles */
		.select__prop :global(.card__container) {
			transform: scale(0.7); /* Escala ligeramente menor en móviles */
		}
	}

	.property-section-container {
		margin-top: 25px;
		padding-top: 20px;
		border-top: 2px solid rgba(255, 255, 255, 0.2);
	}

	.no-results {
		padding: 20px;
		text-align: center;
		font-size: 1.1rem;
		color: #ffcccc;
	}

	.properties-columns {
		display: flex;
		width: 100%;
		gap: 20px;
	}

	.properties-column {
		flex: 1;
		display: flex;
		flex-direction: column;
		align-items: center;
		padding: 10px;
		border: 1px solid rgb(56, 56, 56);
		border-radius: 8px;
		background-color: rgba(56, 56, 56, 0.1);
		overflow-y: auto; /* Enable scrolling for columns with many properties */
		max-height: 80vh; /* Limit the height to prevent excessive scrolling */
	}

	.btn__actions {
		display: flex;
		flex-direction: column;
		width: 100%;
		padding: 15px 0;
		gap: 8px;
	}

	.icon__actions {
		display: flex;
		flex-direction: row;
		flex-wrap: wrap;
		align-items: center;
		justify-content: center;
		gap: 8px;
		width: 100%;
	}

	.search {
		display: flex;
		justify-content: center;
		margin: 10px 0;
	}

	.textAreaCont {
		display: flex;
		flex-direction: column;
		padding: 10px 20px;
		align-items: center;
		justify-content: center;
		width: 100%;
	}

	textarea {
		border-radius: 8px;
		width: 60%;
		height: 80px;
		padding: 8px;
		margin-bottom: 10px;
	}

	.contact-company-subtitle {
		font-size: 0.95rem;
		color: #38bdf8;
		font-weight: 500;
		margin-top: 3px;
	}

	.notes {
		display: flex;
		padding: 5px;
		justify-content: center;
		gap: 10px;
	}

	.features__search {
		display: flex;
		gap: 20px;
		justify-content: center;
		flex-wrap: wrap;
	}

	.cont__contact {
		display: flex;
		justify-content: center;
		gap: 10px;
	}

	.title__props {
		display: flex;
		justify-content: center;
	}

	.waSave {
		display: flex;
		justify-content: center;
		gap: 10px;
		flex-wrap: wrap;
	}

	button i,
	.btn__common i {
		font-size: 1rem;
		padding: 0 6px 0 0;
	}

	:global(.action-icon) {
		display: inline-flex !important;
		align-items: center !important;
		justify-content: center !important;
		padding: 0 !important;
		margin: 0 !important;
		box-sizing: border-box !important;
	}

	.to__show {
		font-size: 1rem;
		padding: 5px 15px 5px 5px;
	}

	.to__showR {
		font-size: 1rem;
		padding: 5px 5px 5px 15px;
	}

	.fa-square-whatsapp {
		color: white;
	}



	.btn__common {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 5px;
		padding: 6px 12px;
		min-width: 120px;
		max-width: 150px;
		height: 32px;
		background: rgb(255, 247, 238);
		color: rgb(56, 56, 56);
		font-weight: 500;
		border-radius: 12px;
		cursor: pointer;
		margin: 3px;
		font-size: 0.85rem;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2);
	}

	.btn__common:hover {
		color: rgb(153, 102, 0);
		background-color: rgb(255, 255, 255);
		box-shadow: 0 2px 4px rgba(0, 0, 0, 0.3);
	}

	.select__prop {
		position: relative;
	}

	.form__propCheck {
		position: absolute;
		top: 10px;
		left: 10px;
		z-index: 20;
	}

	.properties-columns {
		display: flex;
		width: 100%;
		gap: 20px;
	}

	.properties-column {
		flex: 1;
		display: flex;
		flex-direction: column;
		align-items: center;
		padding: 10px;
		border: 1px solid rgb(56, 56, 56);
		border-radius: 8px;
		background-color: rgba(56, 56, 56, 0.1);
	}

	@media (max-width: 1000px) {
		.properties-columns {
			flex-direction: column;
		}

		.properties-column {
			width: 100%;
			margin-bottom: 20px;
		}
	}

	@media (max-width: 1200px) {
		.mainContainer {
			flex-direction: column;
			margin: 0 auto;
		}

		.rigthContainer,
		.leftContainer {
			width: 100%;
		}

		.rigthContainer {
			height: auto;
			min-height: 300px; /* Altura mínima en modo móvil */
		}
	}

	@media (max-width: 500px) {
		.data__container {
			flex-direction: column;
		}

		textarea {
			width: 100%;
		}
		button i,
		.btn__common i {
			padding-right: 6px;
		}
		.waSave {
			flex-direction: column;
			width: 100%;
			align-items: center;
			gap: 4px;
		}
		.btn__common {
			width: 85%;
			height: 32px;
			min-width: auto;
			margin: 2px;
		}

		/* Estilos especiales para botones WhatsApp y Guardar Info */
		.btn__common.btn-whatsapp {
			background-color: #25d366;
			color: white;
		}

		.btn__common.btn-save {
			background-color: #3b5998;
			color: white;
		}

		.cont__contact {
			flex-direction: column;
		}

		.title__props {
			font-size: 0.6rem;
			padding: 20px;
		}

		.form__propCheck {
			position: absolute;
			top: 5px;
			left: 5px;
		}

		.left__title {
			display: felx;
			justify-content: center;
			align-items: center;
			width: 100%;
			font-weight: bold;
			height: auto;
			margin-bottom: 10px;
			overflow: visible; /* Cambiar de 'hidden' a 'visible' */
		}

		.left__title .name {
			font-size: 2rem;
			max-width: 100%;
			padding: 0 10px;
			white-space: normal; /* Cambiar de 'nowrap' a 'normal' */
			overflow: visible; /* Cambiar de 'hidden' a 'visible' */
			text-overflow: clip; /* Quitar ellipsis */
			word-wrap: break-word; /* Permitir que las palabras se rompan */
		}

		.rigth__title {
			width: 100%; /* Cambia de 30% a 100% */
			justify-content: space-around; /* Mejor distribución en móvil */
		}
	}

	.contact-list-switch-bar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		margin-bottom: 1rem;
		padding: 0.65rem 0.9rem;
		background: rgba(15, 23, 42, 0.7);
		border: 1px solid rgba(148, 163, 184, 0.25);
		border-radius: 10px;
	}

	.list-switch {
		display: inline-flex;
		background: rgba(15, 23, 42, 0.9);
		border: 1px solid rgba(148, 163, 184, 0.3);
		border-radius: 999px;
		padding: 3px;
		gap: 4px;
	}

	.list-switch-btn {
		border: none;
		background: transparent;
		color: #cbd5e1;
		padding: 0.38rem 0.85rem;
		border-radius: 999px;
		font-size: 0.84rem;
		font-weight: 600;
		cursor: pointer;
	}

	.list-switch-btn.active {
		background: #6b21a8;
		color: #ffffff;
	}

	.list-switch-btn--eb.active {
		background: #0284c7;
		color: #ffffff;
	}

	.l1-priv-toggle {
		display: inline-flex;
		align-items: center;
		gap: 0.45rem;
		font-size: 0.82rem;
		color: #cbd5e1;
		cursor: pointer;
	}

	.eb-date-presets {
		display: flex;
		flex-wrap: wrap;
		gap: 0.35rem;
	}

	.eb-mini-chip {
		background: rgba(255, 255, 255, 0.08);
		border: 1px solid rgba(255, 255, 255, 0.16);
		color: #cbd5e1;
		border-radius: 8px;
		padding: 0.25rem 0.6rem;
		font-size: 0.78rem;
		cursor: pointer;
	}

	.eb-mini-chip.active {
		background: #0284c7;
		border-color: #38bdf8;
		color: #ffffff;
		font-weight: 600;
	}

	.l2-rule-note {
		margin: 0.25rem 0 0;
		font-size: 0.82rem;
		color: #94a3b8;
	}

	.select__prop-wrap {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}

	.eb-card-footer {
		background: rgba(15, 23, 42, 0.85);
		border: 1px solid rgba(148, 163, 184, 0.2);
		border-radius: 8px;
		padding: 0.45rem 0.5rem;
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}

	.eb-card-meta-row {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 0.35rem;
	}

	.eb-card-meta {
		font-size: 0.73rem;
		color: #cbd5e1;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.eb-card-date {
		font-size: 0.68rem;
		color: #94a3b8;
		white-space: nowrap;
	}

	.eb-card-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.3rem;
	}

	.eb-act-btn {
		flex: 1 1 auto;
		border: 1px solid rgba(148, 163, 184, 0.25);
		background: rgba(30, 41, 59, 0.9);
		color: #e2e8f0;
		border-radius: 6px;
		padding: 0.28rem 0.45rem;
		font-size: 0.72rem;
		font-weight: 600;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 0.25rem;
	}

	.eb-act-wa {
		background: rgba(22, 163, 74, 0.22);
		border-color: rgba(34, 197, 94, 0.45);
		color: #86efac;
	}

	.eb-act-warn {
		background: rgba(234, 88, 12, 0.25);
		border-color: rgba(251, 146, 60, 0.55);
		color: #fed7aa;
	}

	.eb-act-l1 {
		background: rgba(2, 132, 199, 0.25);
		border-color: rgba(56, 189, 248, 0.5);
		color: #bae6fd;
	}

	.eb-act-return {
		background: rgba(217, 119, 6, 0.22);
		border-color: rgba(251, 191, 36, 0.45);
		color: #fde68a;
	}
</style>
