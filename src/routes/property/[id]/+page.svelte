<script lang="ts">
	import { Button, CardContact } from '$components';
	import { formatDate } from '$lib/functions/dateFunctions';
	import { toComaSep } from '$lib/functions/format';
	import type { Property, Contact, Binnacle } from '$lib/types';
	import { goto } from '$app/navigation';
	// import { filtContPropInte } from '$lib/functions/filProperties';
	import { findContactsForProperty } from '$lib/functions/filContacts';
	import {
		formatPaymentModeLabel,
		getPropertyAcceptedPaymentModes,
		getSentContactIdsForProperty,
		isPausedProperty,
		isS3Property,
		normalizePaymentMode,
		PROPERTY_PAUSE_REASONS,
		PROPERTY_STATUS_OPTIONS,
		buildStatusUpdatePayload,
		getPropertyStatusMeta,
		type PropertyStatusKey
	} from '$lib/functions/propertyMatching';
	import { modePays } from '$lib/parameters';
	import { infoToBinnacle } from '$lib/functions/binnSaver';
	import { isStage4Base, isStage4ForBroadcast } from '$lib/functions/contactBadge';
	import { isE4ContactSaturated } from '$lib/functions/copilotoPlanner';
	import { contactsStore, binnaclesStore, propertiesStore, ebColleaguesStore, systStatus } from '$lib/stores/dataStore';
	import { whatsappBroadcastStore } from '$lib/stores/whatsappBroadcastStore';
	import { notifications } from '$lib/stores/notificationStore';
	import EbColleaguePhoneModal from '$lib/components/EbColleaguePhoneModal.svelte';
	import {
		moveEBToL1,
		needsEBReconfirmation,
		resolveColleaguePhone,
		returnL1ToEB,
		sendColleagueWhatsApp
	} from '$lib/functions/propertiesEB';
	import {
		moveWAToL1,
		needsWAReconfirmation,
		returnL1ToWA,
		sendWaColleagueWhatsApp
	} from '$lib/functions/propertiesWA';
	import { deleteDoc, updateDoc, doc, addDoc, collection } from 'firebase/firestore';
	import { db } from '$lib/firebase_toggle';
	import { diaTarde } from '$lib/functions/dateFunctions';
	import { capitalize } from '$lib/functions/capitalize';
	import { sendWhatsApp } from '$lib/functions/whatsapp';
	import { getProposalUrl } from '$lib/functions/urlUtils';
	import { empresa } from '$lib/config/empresa';
	import { formatZona, tagToFeatures } from '$lib/functions/tagConverters';
	import {
		MARKETPLACE_CREATE_GENERAL_URL,
		MARKETPLACE_CREATE_PROPERTY_URL,
		buildMarketplacePackage,
		checkMarketplaceEligibility,
		extractCleanPropertyPhotos
	} from '$lib/functions/marketplaceHelper';
	// findPropertiesForContact
	export let data;
	let property = data.property as Property;
	$: isL2EBProperty = data?.collectionSource === 'propertiesEB';
	$: isL2WAProperty = data?.collectionSource === 'propertiesWA';
	$: isL2Property = isL2EBProperty || isL2WAProperty;
	$: isFromWA = Boolean(isL2WAProperty || property?.fromPropertiesWA || property?.source === 'wa_group');
	$: isFromEB = Boolean(isL2EBProperty || property?.fromPropertiesEB || (property?.inL1 && !isFromWA));
	$: isFromRadarL2 = isFromEB || isFromWA;
	$: ebNeedsReconfirm = isFromWA
		? needsWAReconfirmation(property, 30)
		: isFromEB && needsEBReconfirmation(property, 30);
	let ebBusy = false;
	let ebPhoneModalOpen = false;
	let ebPhoneModalMode: 'wa1' | 'wa2' = 'wa1';

	async function handleDetailColleagueWA(mode: 'wa1' | 'wa2') {
		if (isFromWA) {
			const waPhone = String(property?.agentPhone || '').replace(/\D/g, '');
			if (waPhone.length < 10) {
				notifications.error('Esta propiedad de grupo WA no trae número del colega.', 4500);
				return;
			}
			try {
				const res = await sendWaColleagueWhatsApp(property, mode, waPhone);
				property = {
					...property,
					agentPhone: waPhone,
					...(mode === 'wa1' ? { waRequestedAtMs: res.nowMs } : { waReconfirmedAtMs: res.nowMs })
				};
				notifications.success(
					mode === 'wa1'
						? '📲 WhatsApp de disponibilidad y autorización abierto.'
						: '📲 WhatsApp de reconfirmación (>30d) abierto.',
					4500
				);
			} catch (err: any) {
				notifications.error(err?.message || 'Error al abrir WhatsApp al colega.', 5000);
			}
			return;
		}

		const savedPhone = resolveColleaguePhone(property, $ebColleaguesStore);
		if (!savedPhone) {
			ebPhoneModalMode = mode;
			ebPhoneModalOpen = true;
			return;
		}
		try {
			const res = await sendColleagueWhatsApp(property, mode, savedPhone);
			property = {
				...property,
				agentPhone: savedPhone,
				...(mode === 'wa1' ? { waRequestedAtMs: res.nowMs } : { waReconfirmedAtMs: res.nowMs })
			};
			notifications.success(
				mode === 'wa1'
					? '📲 WhatsApp de disponibilidad y autorización abierto.'
					: '📲 WhatsApp de reconfirmación (>30d) abierto.',
				4500
			);
		} catch (err: any) {
			notifications.error(err?.message || 'Error al abrir WhatsApp al colega.', 5000);
		}
	}

	async function handleDetailMoveToL1() {
		if (ebBusy) return;
		ebBusy = true;
		try {
			const res = isFromWA ? await moveWAToL1(property) : await moveEBToL1(property);
			property = { ...property, inL1: true, l1DocId: res.l1DocId, movedToL1AtMs: res.nowMs };
			notifications.success('✅ Propiedad copiada a L1 como No publicada (marca de agua "En L1" en L2).', 5500);
		} catch (err: any) {
			notifications.error(err?.message || 'No se pudo pasar a L1.', 5000);
		} finally {
			ebBusy = false;
		}
	}

	async function handleDetailReturnToL2() {
		if (ebBusy) return;
		ebBusy = true;
		try {
			if (isFromWA || property?.fromPropertiesWA) {
				await returnL1ToWA(property);
				notifications.info('↩️ Propiedad regresada a L2 Grupos WA y eliminada de L1.', 4500);
			} else {
				await returnL1ToEB(property);
				notifications.info('↩️ Propiedad regresada a L2 y eliminada de L1.', 4500);
			}
			goto('/properties');
		} catch (err: any) {
			notifications.error(err?.message || 'No se pudo regresar a L2.', 5000);
		} finally {
			ebBusy = false;
		}
	}
	let show__contacts = false;
	let contInterested = 'Por_Enviar';
	let contInterest: Contact[] = [];
	let contToRender: Contact[] = [];
	let excludedOtherStagesCount = 0;
	let excludedTooOldCount = 0;
	let excludedSaturatedE4Count = 0;
	let msgToShow = '';
	let poroShowTo: string[] = ['Posobles_Interesados', 'Por_Enviar', 'Ya_Se_Envió'];
	let showBtn = false;
	let contCheck: Contact[] = [];
	let contToSend: Contact;
	let autoMode = false; // Switch: false = Manual 1 a 1 (wa.me, pocos envíos); true = API WhatsApp (2° plano, muchos envíos)
	let isManualSending = false;
	let manualDispatchedIds = new Set<string>();

	// Popup para enviar WhatsApp manual / sin contacto previo
	let showPhonePopup = false;
	let customPhone = '';
	let customName = '';
	let copySuccess = false;

	// Popup para compartir en Facebook, Grupos e Instagram (@matchhome.mx)
	let showSocialPopup = false;
	let socialShareText = '';
	let socialCopySuccess = false;
	let socialToastMsg = '';

	// Popup asistido para publicar en Facebook Marketplace (Perfil Personal · MH/EB/S1)
	let showMarketplacePopup = false;
	let marketplaceCopyText = '';
	let marketplaceCopySuccess = false;
	let marketplaceTitleCopied = false;
	let marketplacePriceCopied = false;
	let marketplaceToastMsg = '';
	let marketplaceDownloading = false;
	let selectedPhotoUrls = new Set<string>();

	// Modal de Pausa / Cuarentena de propiedad (#614) + UX EasyBroker (#637)
	let showPauseModal = false;
	let selectedPauseReason: string = PROPERTY_PAUSE_REASONS[0];
	let pauseNoteInput = '';
	let isUpdatingPause = false;
	let showStatusDropdown = false;
	let statusNoteInput = '';
	let showShareHubModal = false;
	let shareHubTab: 'con_datos' | 'colegas' = 'con_datos';
	let shareHubFeedback = '';

	$: contacts = $contactsStore as Contact[];
	$: currProperty = property as Property;
	$: binnacles = $binnaclesStore as Binnacle[];
	$: currentStatusMeta = getPropertyStatusMeta(property);
	$: isPaused = !currentStatusMeta.isActive || isPausedProperty(property);
	$: marketplaceEligibility = checkMarketplaceEligibility(property);
	$: marketplacePhotos = extractCleanPropertyPhotos(property);
	$: marketplacePkg = buildMarketplacePackage(property);

	// Función robusta para obtener nombre de ubicación (colonia, dirección o municipio)
	function getLocationString(propOrLoc: any): string {
		if (!propOrLoc) return '';
		let rawStr = '';
		if (typeof propOrLoc === 'string') {
			rawStr = propOrLoc;
		} else if (typeof propOrLoc === 'object') {
			if (typeof propOrLoc.name === 'string' && propOrLoc.name) {
				rawStr = propOrLoc.name;
			} else if (typeof propOrLoc.location === 'string' && propOrLoc.location) {
				rawStr = propOrLoc.location;
			} else if (typeof propOrLoc.location === 'object' && propOrLoc.location?.name) {
				rawStr = propOrLoc.location.name;
			} else if (typeof propOrLoc.colonia === 'string' && propOrLoc.colonia) {
				rawStr = propOrLoc.colonia;
			} else if (typeof propOrLoc.ubicacion === 'string' && propOrLoc.ubicacion) {
				rawStr = propOrLoc.ubicacion;
			} else if (typeof propOrLoc.direccion === 'string' && propOrLoc.direccion) {
				rawStr = propOrLoc.direccion;
			}
		}

		if (!rawStr) return '';

		return rawStr
			.replace(/,?\s*Chihuahua,?\s*Chihuahua/gi, '')
			.replace(/,?\s*Chihuahua/gi, '')
			.replaceAll(',', ', ')
			.replace(/\s+/g, ' ')
			.trim();
	}

	// Formato de título estándar: "[Tipo] Col. [Colonia] en [Venta/Renta]"
	function formatPropertyTitle(p: Property): string {
		if (!p) return 'Propiedad';
		const type = p.property_type || 'Propiedad';
		const isRental = p.selecTO === 'rental' || p.selecTO === 'rent' || String(p.tipoOperacion).toLowerCase() === 'renta' || p.operation_type === 'rental';
		const op = isRental ? 'Renta' : 'Venta';
		const col = getLocationString(p);
		if (!col) {
			return `${type} en ${op}`;
		}
		const cleanCol = col.replace(/^colonia\s+/i, '').replace(/^col\.?\s+/i, '').trim();
		return `${type} Col. ${cleanCol} en ${op}`;
	}

	// Funciones de filtrado y despacho (Estricto Etapa 4 + Alta ≤ 2 años: Manual 1 a 1 o WhatsApp Cloud API en 2° plano)
	function computeFilteredLists(
		prop: Property,
		allContacts: Contact[],
		allBinnacles: Binnacle[],
		tab: string,
		resetSelection: boolean = false
	) {
		showBtn = true;
		const binnaclesByContact = new Map<string, Binnacle[]>();
		for (const b of allBinnacles || []) {
			const toId = String(b?.to || '').trim();
			if (!toId) continue;
			const arr = binnaclesByContact.get(toId);
			if (arr) arr.push(b);
			else binnaclesByContact.set(toId, [b]);
		}

		const allMatches = findContactsForProperty(prop, allContacts);
		const stage4Matches = allMatches.filter(isStage4Base);
		const ageEligibleE4 = stage4Matches.filter(isStage4ForBroadcast);
		contInterest = ageEligibleE4.filter(
			(c) => !isE4ContactSaturated(c, binnaclesByContact.get(String(c.id || '').trim()) || [])
		);
		excludedOtherStagesCount = Math.max(0, allMatches.length - stage4Matches.length);
		excludedTooOldCount = Math.max(0, stage4Matches.length - ageEligibleE4.length);
		excludedSaturatedE4Count = Math.max(0, ageEligibleE4.length - contInterest.length);

		const sentContactIds = getSentContactIdsForProperty(prop, allContacts, allBinnacles);

		if (tab === 'Posobles_Interesados') {
			msgToShow = 'Contactos en Etapa 4 (E4) interesados en esta propiedad';
			contToRender = contInterest;
		} else if (tab === 'Por_Enviar') {
			msgToShow = 'Pendientes por enviar (Solo Etapa 4)';
			contToRender = contInterest.filter((doc) => !sentContactIds.has(doc.id));
		} else if (tab === 'Ya_Se_Envió') {
			msgToShow = 'Contactos Etapa 4 a quienes ya se les envió';
			contToRender = contInterest.filter((doc) => sentContactIds.has(doc.id));
		}

		if (resetSelection) {
			contCheck = [];
			manualDispatchedIds = new Set();
		} else {
			const renderIds = new Set(contToRender.map((c) => c.id));
			contCheck = contCheck.filter((c) => renderIds.has(c.id));
		}
	}

	const listToRender = () => {
		computeFilteredLists(currProperty, contacts, binnacles, contInterested, true);
	};

	$: if (show__contacts && currProperty) {
		computeFilteredLists(currProperty, contacts, binnacles, contInterested, false);
	}

	$: sentContactIdsForProp = getSentContactIdsForProperty(property, contacts, binnacles);

	function isContactQueued(cont: Contact, queuedKeys: string[]): boolean {
		if (!property?.public_id || !cont?.id) return false;
		return queuedKeys.includes(`${property.public_id.trim()}::${cont.id.trim()}`);
	}

	function isContactSent(cont: Contact, sentKeys: string[], sentIds: Set<string | undefined>): boolean {
		if (!cont?.id) return false;
		if (sentIds.has(cont.id)) return true;
		if (!property?.public_id) return false;
		return sentKeys.includes(`${property.public_id.trim()}::${cont.id.trim()}`);
	}

	$: pendingManualContacts = contCheck.filter(
		(c) =>
			!isContactSent(c, $whatsappBroadcastStore.sentKeys, sentContactIdsForProp) &&
			!(c.id && manualDispatchedIds.has(c.id))
	);
	$: nextManualContact = pendingManualContacts[0] || null;

	const selectAll = (e: Event) => {
		const isChecked = (e.target as HTMLInputElement).checked;
		if (!isChecked) {
			contCheck = [];
			manualDispatchedIds = new Set();
			return;
		}
		const queued = $whatsappBroadcastStore.queuedKeys;
		contCheck = contToRender.filter((c) => !isContactQueued(c, queued));
	};

	// Decide entre envío Manual (1 a 1 vía wa.me) o Automático por WhatsApp Cloud API en 2° plano (SOLO Etapa 4)
	async function sendProperty() {
		if (isPaused) {
			notifications.warning('Esta propiedad está en pausa/cuarentena. Reactívala antes de enviarla.', 5000);
			return;
		}
		if (contCheck.length === 0) {
			notifications.warning('Selecciona al menos un contacto de Etapa 4 para enviar.', 4000);
			return;
		}

		if (autoMode) {
			const enqueued = whatsappBroadcastStore.enqueue(currProperty, contCheck);
			if (enqueued > 0) {
				contCheck = [];
			}
			return;
		}

		// Modo Manual (1 a 1): ideal cuando son pocos WAs
		if (isManualSending) return;
		const target = nextManualContact;
		if (!target) {
			notifications.success('✅ Todos los contactos seleccionados ya fueron atendidos.', 4500);
			contCheck = [];
			manualDispatchedIds = new Set();
			return;
		}

		isManualSending = true;
		contToSend = target;
		try {
			const sentOk = await sendWA(target);
			if (sentOk && target.id) {
				const nextDispatched = new Set(manualDispatchedIds);
				nextDispatched.add(target.id);
				manualDispatchedIds = nextDispatched;

				const remaining = contCheck.filter(
					(c) =>
						c.id !== target.id &&
						!isContactSent(c, $whatsappBroadcastStore.sentKeys, sentContactIdsForProp) &&
						!(c.id && nextDispatched.has(c.id))
				);

				if (remaining.length === 0) {
					notifications.success('✅ Envío manual completado para los contactos seleccionados.', 5000);
					contCheck = [];
					manualDispatchedIds = new Set();
				}
			}
		} finally {
			isManualSending = false;
		}
	}

	const sendWA = async (contact: Contact): Promise<boolean> => {
		// Validaciones más robustas
		if (!contact || !contact.telephon) {
			alert('El contacto debe tener un número de teléfono');
			return false;
		}

		if (!contact.id) {
			alert('Error: El contacto no tiene un ID válido');
			console.error('Contacto sin ID:', contact);
			return false;
		}

		if (!property || !property.public_id) {
			alert('Error: La propiedad no tiene un ID válido');
			console.error('Propiedad sin public_id:', property);
			return false;
		}

		console.log('📤 Enviando propiedad:', {
			contactName: contact.name,
			contactId: contact.id,
			propertyId: property.public_id,
			telephon: contact.telephon
		});

		let saludoHora = diaTarde();
		let contacto = contact.name ? capitalize(contact.name) : '';
		let propUrl = property?.public_id
			? getProposalUrl(property.public_id, contact.id || contact.name)
			: (property?.public_url || '');
		let saludo = contacto ? `¡${saludoHora}, ${contacto}!` : `¡${saludoHora}!`;
		let infoContacto = `${empresa.agentName}, asesor de ventas en ${empresa.companyName}, tel. ${empresa.phoneNumber}, email ${empresa.email}. Visita ${empresa.companyUrl} ¡Seguro encuentras algo de interés!`;
		const shareText = isS3Property(property)
			? 'Te comparto la información de esta propiedad (es de un compañero con quien hacemos sinergia).'
			: 'Te comparto la información de esta propiedad.';
		let msg = propUrl
			? `${propUrl}\n\n${saludo} ${shareText}\n\n${infoContacto}`
			: `${saludo} Te comparto la información.\n\n${infoContacto}`;
		let tel = contact.telephon;

		try {
			// Enviar WhatsApp primero
			sendWhatsApp(tel, msg);

			// Crear objeto de bitácora con validaciones
			const newBinnacle: Binnacle = {
				date: Date.now(),
				comment: property.public_id.trim(), // Asegurar que no tenga espacios extra
				to: contact.id.trim(), // Asegurar que el ID esté limpio
				action: 'Propiedad enviada: ' // ✅ Espacio al final consistente con otros archivos
			};

			// Guardar en bitácora y registrar en sendedProperties del contacto
			await infoToBinnacle(newBinnacle);

			console.log(`✅ Bitácora guardada exitosamente: ${contact.name} - ${property.public_id}`);
			return true;
		} catch (error) {
			console.error('❌ Error al guardar en bitácora:', error);
			// Mostrar error al usuario pero no interrumpir el flujo
			alert(
				`Advertencia: El mensaje se envió pero hubo un error al guardar el registro. Error: ${error}`
			);
			return false;
		}
	};

	function handleWhatsAppClick() {
		if (!isPaused && contToSend && contToSend.telephon) {
			sendWA(contToSend);
		} else {
			showPhonePopup = true;
		}
	}

	async function sendCustomWhatsApp() {
		const clean = customPhone.replace(/\D/g, '');
		if (!clean || clean.length < 10) {
			alert('Por favor ingresa un número de teléfono válido (10 dígitos).');
			return;
		}

		let saludoHora = diaTarde();
		let contacto = customName.trim() ? capitalize(customName.trim()) : '';
		let propUrl = property?.public_id
			? getProposalUrl(property.public_id, contacto || '')
			: (property?.public_url || '');
		let saludo = contacto ? `¡${saludoHora}, ${contacto}!` : `¡${saludoHora}!`;
		let infoContacto = `${empresa.agentName}, asesor de ventas en ${empresa.companyName}, tel. ${empresa.phoneNumber}, email ${empresa.email}. Visita ${empresa.companyUrl} ¡Seguro encuentras algo de interés!`;
		const shareText = isS3Property(property)
			? 'Te comparto la información de esta propiedad (es de un compañero con quien hacemos sinergia).'
			: 'Te comparto la información de esta propiedad.';
		let msg = propUrl
			? `${propUrl}\n\n${saludo} ${shareText}\n\n${infoContacto}`
			: `${saludo} Te comparto la información.\n\n${infoContacto}`;

		// Abrir WhatsApp con el número limpio
		sendWhatsApp(clean, msg);

		// Registrar en bitácora si es posible
		try {
			const newBinnacle: Binnacle = {
				date: Date.now(),
				comment: (property.public_id || '').trim(),
				to: `Tel: ${clean}${contacto ? ` (${contacto})` : ''}`,
				action: 'Propiedad enviada por WhatsApp: '
			};
			await addDoc(collection(db, 'binnacles'), newBinnacle);
			console.log(`✅ Bitácora guardada para envío manual a ${clean}`);
		} catch (err) {
			console.warn('No se pudo registrar en bitácora:', err);
		}

		showPhonePopup = false;
		customPhone = '';
		customName = '';
	}

	function copyCustomLink() {
		const contacto = customName.trim() ? capitalize(customName.trim()) : '';
		const propUrl = property?.public_id
			? getProposalUrl(property.public_id, contacto || '')
			: (property?.public_url || '');

		if (propUrl) {
			navigator.clipboard.writeText(propUrl);
			copySuccess = true;
			setTimeout(() => {
				copySuccess = false;
			}, 2500);
		}
	}

	function closePhonePopup() {
		showPhonePopup = false;
		copySuccess = false;
	}

	const findCustomers = () => {
		if (isPaused) {
			notifications.warning('Esta propiedad está en pausa/cuarentena. Reactívala para difundirla a contactos.', 5000);
			return;
		}
		listToRender();
		show__contacts = !show__contacts;
		$systStatus = 'sendPropToContacts';
		// console.log("$propertyStore, $contactsStore", $systStatus);
	};

	function getTargetPropertyDocId(): string {
		return String(property?.docId || property?.id || property?.public_id || '').trim();
	}

	function syncPausedStateInStore(targetId: string, patch: Partial<Property>) {
		const normalizedTarget = targetId.toUpperCase();
		propertiesStore.update((list) =>
			list.map((item) => {
				const candidates = [item.docId, item.id, item.public_id]
					.filter(Boolean)
					.map((v) => String(v).trim().toUpperCase());
				if (candidates.includes(normalizedTarget)) {
					return { ...item, ...patch };
				}
				return item;
			})
		);
	}

	function openPauseModal() {
		selectedPauseReason = property?.pauseReason && PROPERTY_PAUSE_REASONS.includes(property.pauseReason as any)
			? property.pauseReason
			: PROPERTY_PAUSE_REASONS[0];
		pauseNoteInput = property?.pauseNote || '';
		showPauseModal = true;
	}

	function closePauseModal() {
		if (isUpdatingPause) return;
		showPauseModal = false;
	}

	async function confirmPauseProperty() {
		if (isUpdatingPause) return;
		const targetDocId = getTargetPropertyDocId();
		if (!targetDocId) {
			notifications.error('No se encontró el ID del documento de la propiedad.', 5000);
			return;
		}

		isUpdatingPause = true;
		const note = pauseNoteInput.trim();
		const nowMs = Date.now();
		const payload = {
			isPaused: true,
			property_status: 'pausada',
			pauseReason: selectedPauseReason,
			pauseNote: note,
			pausedAt: nowMs,
			updated_at: new Date(nowMs).toISOString()
		};

		try {
			await updateDoc(doc(db, 'properties', targetDocId), payload);
			property = { ...property, ...payload };
			syncPausedStateInStore(targetDocId, payload);
			show__contacts = false;
			showPauseModal = false;

			try {
				await addDoc(collection(db, 'binnacles'), {
					date: nowMs,
					comment: (property.public_id || targetDocId).trim(),
					to: `${selectedPauseReason}${note ? ` — ${note}` : ''}`,
					action: 'Propiedad pausada: '
				});
			} catch (binnErr) {
				console.warn('No se pudo registrar bitácora de pausa:', binnErr);
			}

			notifications.warning(
				`⏸ Propiedad puesta en pausa (${selectedPauseReason}). Excluida de Copiloto IA, difusiones y MatchHomeSite.`,
				6000
			);
		} catch (err: any) {
			console.error('Error al pausar propiedad:', err);
			notifications.error(`No se pudo pausar la propiedad: ${err?.message || 'Error en Firestore'}`, 6000);
		} finally {
			isUpdatingPause = false;
		}
	}

	async function reactivateProperty() {
		if (isUpdatingPause) return;
		const targetDocId = getTargetPropertyDocId();
		if (!targetDocId) {
			notifications.error('No se encontró el ID del documento de la propiedad.', 5000);
			return;
		}

		isUpdatingPause = true;
		const nowMs = Date.now();
		const payload = {
			isPaused: false,
			property_status: 'available',
			pauseReason: '',
			pauseNote: '',
			pausedAt: null,
			updated_at: new Date(nowMs).toISOString()
		};

		try {
			await updateDoc(doc(db, 'properties', targetDocId), payload);
			property = { ...property, ...payload };
			syncPausedStateInStore(targetDocId, payload);

			try {
				await addDoc(collection(db, 'binnacles'), {
					date: nowMs,
					comment: (property.public_id || targetDocId).trim(),
					to: 'Reactivada en catálogo',
					action: 'Propiedad reactivada: '
				});
			} catch (binnErr) {
				console.warn('No se pudo registrar bitácora de reactivación:', binnErr);
			}

			notifications.success(
				'✅ Propiedad reactivada y visible de nuevo en catálogo, Copiloto IA y MatchHomeSite.',
				5500
			);
		} catch (err: any) {
			console.error('Error al reactivar propiedad:', err);
			notifications.error(`No se pudo reactivar la propiedad: ${err?.message || 'Error en Firestore'}`, 6000);
		} finally {
			isUpdatingPause = false;
		}
	}

	const actCancel = () => {
		property = {} as Property;
		goto('/properties');
	};

	const cancel = () => {
		$systStatus = '';
		goto('/properties');
	};

	const editProp = (id: string) => {
		const targetId = property.public_id || property.id || property.clavePropiedad || id;
		if (targetId) {
			goto(`/subir-propiedad?edit=${encodeURIComponent(targetId)}`);
		}
	};

	const deleProperty = async (id: string) => {
		if (confirm('Deseas eliminar definitivamente la propiedad?')) {
			const targetId = property.docId || property.id || property.public_id;
			if (targetId) {
				await deleteDoc(doc(db, 'properties', targetId));
			}
			goto('/properties');
		} else {
			return;
		}
	};



	// const toComaSep = (num: number) => {
	//   return new Intl.NumberFormat('es-MX').format(num)
	// };

	const followLink = () => {
		if (isPaused && property?.public_id) {
			window.open(getProposalUrl(property.public_id, 'Vista_Previa'), '_blank');
		} else if (property?.public_url) {
			window.open(property.public_url, '_blank');
		} else if (property?.public_id) {
			window.open(getProposalUrl(property.public_id), '_blank');
		}
	};

	function getPublicSocialUrl(p: Property): string {
		const id = p?.public_id || p?.easybroker_id || p?.id || p?.clavePropiedad || '';
		if (id) {
			return `https://matchhome.vercel.app/property/${encodeURIComponent(id.trim())}`;
		}
		return p?.public_url || 'https://matchhome.vercel.app';
	}

	function buildDefaultSocialCopy(p: Property): string {
		if (!p) return '';
		const title = formatPropertyTitle(p);
		const priceStr = p.price ? `$${toComaSep(Number(p.price))} MXN` : 'Precio a consultar';
		const specs: string[] = [];
		if (Number(p.bedrooms) > 0) specs.push(`🛏️ ${Number(p.bedrooms)} Recámaras`);
		if (Number(p.bathrooms) > 0) specs.push(`🚿 ${Number(p.bathrooms)} Baños`);
		if (Number(p.half_bathrooms) > 0) specs.push(`🚽 ${Number(p.half_bathrooms)} Medios baños`);
		if (Number(p.parking_spaces) > 0) specs.push(`🚗 ${Number(p.parking_spaces)} Estacionamientos`);
		if (Number(p.construction_size) > 0) specs.push(`📐 ${Number(p.construction_size)} m² construcción`);
		if (Number(p.lot_size) > 0) specs.push(`🌳 ${Number(p.lot_size)} m² terreno`);

		const zona = formatZona(p);
		const amenidades = tagToFeatures(p.tags || []);
		const rawDesc = (p.description || p.public_description || '').replace(/<[^>]*>?/gm, '').replace(/\s+/g, ' ').trim();
		const shortDesc = rawDesc.length > 220 ? `${rawDesc.substring(0, 217)}...` : rawDesc;
		const pubUrl = getPublicSocialUrl(p);
		const waPhone = (empresa?.phoneNumber || '6145404003').replace(/\D/g, '');

		const lines: string[] = [
			`🏡 ${title.toUpperCase()}`,
			`💰 ${priceStr}${zona ? ` | 📍 Zona ${zona}` : ''}`
		];

		if (specs.length > 0) {
			lines.push('', specs.join(' • '));
		}
		if (amenidades.length > 0) {
			lines.push(`✨ Equipo y amenidades: ${amenidades.join(', ')}`);
		}
		if (shortDesc) {
			lines.push('', shortDesc);
		}

		lines.push(
			'',
			`📲 Informes y citas por WhatsApp: https://wa.me/52${waPhone}`,
			`🔗 Ver galería completa y ubicación: ${pubUrl}`
		);

		return lines.join('\n');
	}

	function openSocialSharePopup() {
		if (isPaused) {
			notifications.warning('Propiedad en pausa/cuarentena. Reactívala antes de compartirla en redes.', 5000);
			return;
		}
		socialShareText = buildDefaultSocialCopy(property);
		socialCopySuccess = false;
		socialToastMsg = '';
		showSocialPopup = true;
	}

	function closeSocialSharePopup() {
		showSocialPopup = false;
		socialCopySuccess = false;
		socialToastMsg = '';
	}

	async function copySocialTextToClipboard(customFeedback?: string) {
		try {
			await navigator.clipboard.writeText(socialShareText);
			socialCopySuccess = true;
			socialToastMsg = customFeedback || '✅ ¡Texto comercial copiado al portapapeles! Solo presiona Ctrl+V (o Pegar) en Facebook/Instagram.';
			setTimeout(() => {
				socialCopySuccess = false;
			}, 4000);
		} catch (err) {
			console.warn('No se pudo copiar al portapapeles:', err);
		}
	}

	async function logSocialShareBinnacle(channelLabel: string) {
		try {
			const newBinnacle: Binnacle = {
				date: Date.now(),
				comment: (property?.public_id || '').trim(),
				to: channelLabel,
				action: 'Propiedad compartida en redes: '
			};
			await addDoc(collection(db, 'binnacles'), newBinnacle);
		} catch (err) {
			console.warn('No se pudo registrar bitácora social:', err);
		}
	}

	async function shareOnFacebookAndGroups() {
		const shareUrl = getPublicSocialUrl(property);
		await copySocialTextToClipboard('✅ ¡Texto copiado! En la ventana de Facebook elige "Compartir en un grupo" o en tu muro y presiona Ctrl+V.');
		const fbSharerUrl = `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(shareUrl)}`;
		window.open(fbSharerUrl, 'facebook-share-dialog', 'width=720,height=680,noopener,noreferrer');
		await logSocialShareBinnacle('Facebook / Grupos');
	}

	async function shareInFacebookGroupsFeed() {
		await copySocialTextToClipboard('✅ ¡Texto y link copiados! Elige tu grupo (ej. Casas en Venta y Renta en Chihuahua) y presiona Ctrl+V.');
		window.open('https://www.facebook.com/groups/joins/', '_blank', 'noopener,noreferrer');
		await logSocialShareBinnacle('Grupos de Facebook');
	}

	async function shareOnMetaPageAndInstagram() {
		await copySocialTextToClipboard('✅ ¡Texto copiado! Sube la foto en Meta Business Suite y pega el texto (Ctrl+V) para publicar en Match Home + @matchhome.mx.');
		// Forzar ID oficial verificado: Portfolio MatchHome (823519881333281) y Página (296651260964331)
		window.open('https://business.facebook.com/latest/composer?business_id=823519881333281&page_id=296651260964331&asset_id=296651260964331', '_blank', 'noopener,noreferrer');
		await logSocialShareBinnacle('Facebook Match Home + Instagram @matchhome.mx');
	}

	function openMarketplacePopup() {
		marketplaceEligibility = checkMarketplaceEligibility(property);
		marketplacePhotos = extractCleanPropertyPhotos(property);
		marketplacePkg = buildMarketplacePackage(property);
		marketplaceCopyText = marketplacePkg.copy;
		marketplaceCopySuccess = false;
		marketplaceTitleCopied = false;
		marketplacePriceCopied = false;
		marketplaceToastMsg = '';
		selectedPhotoUrls = new Set(marketplacePhotos.slice(0, 10));
		showSocialPopup = false;
		showMarketplacePopup = true;
	}

	function closeMarketplacePopup() {
		showMarketplacePopup = false;
		marketplaceCopySuccess = false;
		marketplaceToastMsg = '';
	}

	async function copyMarketplaceText(customFeedback?: string) {
		try {
			await navigator.clipboard.writeText(marketplaceCopyText);
			marketplaceCopySuccess = true;
			marketplaceToastMsg =
				customFeedback ||
				'✅ ¡Copy limpio copiado al portapapeles! Recuerda publicarlo desde tu Perfil Personal.';
			setTimeout(() => {
				marketplaceCopySuccess = false;
			}, 4000);
		} catch (err) {
			console.warn('No se pudo copiar el copy de Marketplace:', err);
		}
	}

	async function copyMarketplaceField(value: string, kind: 'title' | 'price') {
		try {
			await navigator.clipboard.writeText(value);
			if (kind === 'title') {
				marketplaceTitleCopied = true;
				setTimeout(() => (marketplaceTitleCopied = false), 2200);
			} else {
				marketplacePriceCopied = true;
				setTimeout(() => (marketplacePriceCopied = false), 2200);
			}
		} catch (err) {
			console.warn('No se pudo copiar campo:', err);
		}
	}

	function toggleMarketplacePhoto(url: string) {
		const next = new Set(selectedPhotoUrls);
		if (next.has(url)) next.delete(url);
		else next.add(url);
		selectedPhotoUrls = next;
	}

	function selectAllMarketplacePhotos() {
		selectedPhotoUrls = new Set(marketplacePhotos);
	}

	function clearMarketplacePhotos() {
		selectedPhotoUrls = new Set();
	}

	function buildPhotoFilename(url: string, idx: number): string {
		const baseId = String(property?.public_id || 'propiedad')
			.trim()
			.replace(/[^a-zA-Z0-9_-]/g, '_');
		let ext = 'jpg';
		try {
			const pathname = new URL(url).pathname.toLowerCase();
			const match = pathname.match(/\.(jpg|jpeg|png|webp)$/);
			if (match) ext = match[1];
		} catch {
			// fallback jpg
		}
		return `${baseId}_foto_${String(idx + 1).padStart(2, '0')}.${ext}`;
	}

	async function downloadSelectedMarketplacePhotos() {
		if (!marketplaceEligibility.allowed || marketplaceDownloading) return;
		const targets = marketplacePhotos.filter((u) => selectedPhotoUrls.has(u));
		if (targets.length === 0) {
			marketplaceToastMsg = '⚠️ Selecciona al menos una foto para descargar.';
			return;
		}

		marketplaceDownloading = true;
		marketplaceToastMsg = `⬇️ Descargando ${targets.length} foto${targets.length === 1 ? '' : 's'} limpia${targets.length === 1 ? '' : 's'}...`;

		try {
			for (let i = 0; i < targets.length; i++) {
				const photoUrl = targets[i];
				const filename = buildPhotoFilename(photoUrl, i);
				const downloadHref = `/api/properties/photo-download?url=${encodeURIComponent(photoUrl)}&filename=${encodeURIComponent(filename)}`;
				const a = document.createElement('a');
				a.href = downloadHref;
				a.download = filename;
				document.body.appendChild(a);
				a.click();
				document.body.removeChild(a);

				if (i < targets.length - 1) {
					await new Promise((resolve) => setTimeout(resolve, 250));
				}
			}
			marketplaceToastMsg = `✅ Descarga iniciada para ${targets.length} foto${targets.length === 1 ? '' : 's'}. Ahora súbelas en el formulario de Marketplace.`;
		} catch (err) {
			console.warn('Error descargando fotos limpias:', err);
			marketplaceToastMsg = '⚠️ Hubo un problema al iniciar las descargas; puedes abrir cada foto en pestaña nueva desde las miniaturas.';
		} finally {
			marketplaceDownloading = false;
		}
	}

	async function copyAndOpenMarketplace() {
		if (!marketplaceEligibility.allowed) return;
		await copyMarketplaceText(
			'✅ ¡Copy limpio copiado! Verifica que estás en tu Perfil Personal de Facebook y pega con Ctrl + V.'
		);
		window.open(MARKETPLACE_CREATE_PROPERTY_URL, '_blank', 'noopener,noreferrer');
		await logSocialShareBinnacle('Facebook Marketplace (Perfil Personal)');
	}

	// ===== UX ESTILO EASYBROKER: SELECTOR DE 6 ESTATUS + MENÚ ÚNICO COMPARTIR (#637) =====
	function toggleStatusDropdown() {
		if (!showStatusDropdown) {
			statusNoteInput = property?.pauseNote || '';
		}
		showStatusDropdown = !showStatusDropdown;
	}

	let isUpdatingPaymentModes = false;
	let showPaymentEditor = false;
	let lastPropKeyForPaymentEditor = '';
	$: {
		const propKey = String(property?.public_id || (property as any)?.id || '');
		if (propKey !== lastPropKeyForPaymentEditor) {
			lastPropKeyForPaymentEditor = propKey;
			showPaymentEditor = false;
		}
	}
	$: acceptedPaymentModesNormalized = getPropertyAcceptedPaymentModes(property);
	$: paymentRestrictionTooltip =
		acceptedPaymentModesNormalized.length > 0
			? `Restricción de pago: ${acceptedPaymentModesNormalized.map(formatPaymentModeLabel).join(', ')}`
			: 'Formas de pago: sin restricción (clic para editar)';
	$: paymentRestrictionShortText =
		acceptedPaymentModesNormalized.length === 0
			? ''
			: acceptedPaymentModesNormalized.length === 1
				? `Solo ${formatPaymentModeLabel(acceptedPaymentModesNormalized[0]).toLowerCase() === 'contado' ? 'contado' : formatPaymentModeLabel(acceptedPaymentModesNormalized[0])}`
				: acceptedPaymentModesNormalized.length === 2
					? acceptedPaymentModesNormalized.map(formatPaymentModeLabel).join(', ')
					: `${acceptedPaymentModesNormalized.length} formas pago`;

	async function saveAcceptedPaymentModes(nextModes: string[]) {
		if (isUpdatingPaymentModes || isL2Property) return;
		const targetDocId = getTargetPropertyDocId();
		if (!targetDocId) {
			notifications.error('No se encontró el ID del documento de la propiedad.', 5000);
			return;
		}
		const cleanModes = Array.from(
			new Set(nextModes.map((m) => formatPaymentModeLabel(m)).filter(Boolean))
		);
		const nowMs = Date.now();
		const payload: Partial<Property> = {
			acceptedPaymentModes: cleanModes
		};
		isUpdatingPaymentModes = true;
		try {
			await updateDoc(doc(db, 'properties', targetDocId), {
				...payload,
				updated_at: new Date(nowMs).toISOString()
			});
			property = { ...property, ...payload };
			syncPausedStateInStore(targetDocId, payload);
			try {
				await addDoc(collection(db, 'binnacles'), {
					date: nowMs,
					comment: (property.public_id || targetDocId).trim(),
					to: cleanModes.length > 0 ? cleanModes.join(', ') : 'Todas las formas de pago',
					action: 'Se editó forma de pago aceptada: ',
					actorType: 'human',
					auditStatus: 'ok'
				});
			} catch (binnErr) {
				console.warn('No se pudo registrar bitácora de forma de pago:', binnErr);
			}
			notifications.success(
				cleanModes.length > 0
					? `Formas de pago actualizadas: ${cleanModes.join(', ')}.`
					: 'Restricción quitada: acepta todas las formas de pago.',
				4000
			);
		} catch (err: any) {
			console.error('Error actualizando formas de pago aceptadas:', err);
			notifications.error(`No se pudo actualizar: ${err?.message || 'Error en Firestore'}`, 5500);
		} finally {
			isUpdatingPaymentModes = false;
		}
	}

	function togglePropertyPaymentMode(mode: string) {
		const norm = normalizePaymentMode(mode);
		const current = getPropertyAcceptedPaymentModes(property);
		const next = current.includes(norm)
			? current.filter((m) => m !== norm)
			: [...current, norm];
		saveAcceptedPaymentModes(next);
	}

	function toggleOnlyCashProperty() {
		const current = getPropertyAcceptedPaymentModes(property);
		const isOnlyCash = current.length === 1 && current[0] === 'contado';
		saveAcceptedPaymentModes(isOnlyCash ? [] : ['Contado']);
	}

	async function selectPropertyStatus(statusKey: PropertyStatusKey) {
		if (isUpdatingPause) return;
		const targetDocId = getTargetPropertyDocId();
		if (!targetDocId) {
			notifications.error('No se encontró el ID del documento de la propiedad.', 5000);
			return;
		}

		const nextMeta =
			PROPERTY_STATUS_OPTIONS.find((opt) => opt.key === statusKey) || PROPERTY_STATUS_OPTIONS[1];
		const nowMs = Date.now();
		const noteToSave = statusKey === 'available' ? '' : statusNoteInput.trim();
		const payload = buildStatusUpdatePayload(statusKey, noteToSave, nowMs);

		isUpdatingPause = true;
		try {
			await updateDoc(doc(db, 'properties', targetDocId), payload);
			property = { ...property, ...payload };
			syncPausedStateInStore(targetDocId, payload);
			if (!nextMeta.isActive) {
				show__contacts = false;
			}
			showStatusDropdown = false;

			try {
				await addDoc(collection(db, 'binnacles'), {
					date: nowMs,
					comment: (property.public_id || targetDocId).trim(),
					to: `${nextMeta.label}${noteToSave ? ` — ${noteToSave}` : ''}`,
					action: 'Cambio de estatus propiedad: '
				});
			} catch (binnErr) {
				console.warn('No se pudo registrar bitácora de estatus:', binnErr);
			}

			if (nextMeta.isActive) {
				notifications.success(
					'✅ Propiedad Publicada y visible de nuevo en catálogo, CIA y MatchHomeSite.',
					5000
				);
			} else {
				notifications.warning(
					`Estatus actualizado a "${nextMeta.label}". Excluida de CIA, difusiones y MatchHomeSite.`,
					5500
				);
			}
		} catch (err: any) {
			console.error('Error al cambiar estatus de propiedad:', err);
			notifications.error(`No se pudo actualizar estatus: ${err?.message || 'Error en Firestore'}`, 6000);
		} finally {
			isUpdatingPause = false;
		}
	}

	function openShareHubModal() {
		shareHubTab = 'con_datos';
		shareHubFeedback = '';
		showShareHubModal = true;
	}

	function closeShareHubModal() {
		showShareHubModal = false;
		shareHubFeedback = '';
	}

	function buildColleagueShareCopy(p: Property): string {
		if (!p) return '';
		const title = formatPropertyTitle(p);
		const priceStr = p.price ? `$${toComaSep(Number(p.price))} MXN` : 'Precio a consultar';
		const specs: string[] = [];
		if (Number(p.bedrooms) > 0) specs.push(`${Number(p.bedrooms)} Recámaras`);
		if (Number(p.bathrooms) > 0) specs.push(`${Number(p.bathrooms)} Baños`);
		if (Number(p.half_bathrooms) > 0) specs.push(`${Number(p.half_bathrooms)} Medios baños`);
		if (Number(p.parking_spaces) > 0) specs.push(`${Number(p.parking_spaces)} Estacionamientos`);
		if (Number(p.construction_size) > 0) specs.push(`${Number(p.construction_size)} m² construcción`);
		if (Number(p.lot_size) > 0) specs.push(`${Number(p.lot_size)} m² terreno`);

		const zona = formatZona(p);
		const amenidades = tagToFeatures(p.tags || []);
		const rawDesc = (p.description || p.public_description || '')
			.replace(/<[^>]*>?/gm, '')
			.replace(/\s+/g, ' ')
			.trim();
		const shortDesc = rawDesc.length > 260 ? `${rawDesc.substring(0, 257)}...` : rawDesc;

		const lines: string[] = [
			`🏡 ${title.toUpperCase()}`,
			`💰 ${priceStr}${zona ? ` | 📍 Zona ${zona}` : ''}`
		];
		if (specs.length > 0) {
			lines.push('', specs.join(' • '));
		}
		if (amenidades.length > 0) {
			lines.push(`✨ Amenidades: ${amenidades.join(', ')}`);
		}
		if (shortDesc) {
			lines.push('', shortDesc);
		}
		lines.push('', '🤝 Propiedad disponible para compartir comisión / sinergia con colegas.');
		return lines.join('\n');
	}

	async function copyShareHubLink() {
		let url = '';
		if (isPaused && property?.public_id) {
			url =
				shareHubTab === 'con_datos'
					? getProposalUrl(property.public_id, 'Cliente')
					: getProposalUrl(property.public_id, 'Colega');
		} else {
			url =
				shareHubTab === 'con_datos'
					? property?.public_id
						? getProposalUrl(property.public_id)
						: getPublicSocialUrl(property)
					: getPublicSocialUrl(property);
		}
		try {
			await navigator.clipboard.writeText(url);
			shareHubFeedback = `✅ Enlace copiado: ${url}`;
		} catch (err) {
			console.warn('No se pudo copiar enlace:', err);
		}
	}

	async function copyShareHubText() {
		const text =
			shareHubTab === 'con_datos'
				? buildDefaultSocialCopy(property)
				: buildColleagueShareCopy(property);
		try {
			await navigator.clipboard.writeText(text);
			shareHubFeedback =
				shareHubTab === 'con_datos'
					? '✅ Ficha copiada con tus datos de contacto.'
					: '✅ Ficha neutra copiada para colegas (sin datos personales).';
		} catch (err) {
			console.warn('No se pudo copiar ficha:', err);
		}
	}

	async function launchShareHubWhatsApp() {
		if (shareHubTab === 'con_datos') {
			closeShareHubModal();
			handleWhatsAppClick();
			return;
		}
		const colleagueText = buildColleagueShareCopy(property);
		try {
			await navigator.clipboard.writeText(colleagueText);
		} catch {
			// Ignorar si falla portapapeles
		}
		window.open(
			`https://wa.me/?text=${encodeURIComponent(colleagueText)}`,
			'_blank',
			'noopener,noreferrer'
		);
		await logSocialShareBinnacle('WhatsApp Para Colegas (Sinergia)');
		shareHubFeedback = '✅ Abriendo WhatsApp con ficha neutra para colegas.';
	}

	function launchShareHubSocial() {
		closeShareHubModal();
		openSocialSharePopup();
	}

	function launchShareHubMarketplace() {
		closeShareHubModal();
		openMarketplacePopup();
	}
</script>

<svelte:window on:click={() => (showStatusDropdown = false)} />

<!-- Title -->
<div class="container">
	<div class="mainContainer">
		<div class="eb-page-top">
			<h2>Propiedad Seleccionada</h2>

			<!-- BARRA LIMPIA ESTILO EASYBROKER (#637) -->
			<div class="eb-toolbar">
				<div class="eb-toolbar-left">
					<!-- Dropdown único de 6 Estatus -->
					<div
						class="eb-status-wrapper"
						on:click|stopPropagation
						on:keydown|stopPropagation
						role="presentation"
					>
						<button
							type="button"
							class="eb-pill-btn eb-status-trigger"
							disabled={isUpdatingPause}
							on:click={toggleStatusDropdown}
							aria-expanded={showStatusDropdown}
						>
							<span class="eb-status-dot" style="background: {currentStatusMeta.dotColor};"></span>
							<span>{isUpdatingPause ? 'Guardando...' : currentStatusMeta.label}</span>
							<i class="fa-solid fa-chevron-down eb-chevron"></i>
						</button>

						{#if showStatusDropdown}
							<div class="eb-status-dropdown" role="menu" aria-label="Cambiar estatus">
								<div class="eb-dropdown-title">Cambiar estatus</div>
								<div class="eb-status-list">
									{#each PROPERTY_STATUS_OPTIONS as opt (opt.key)}
										{@const isSelected = currentStatusMeta.key === opt.key}
										<button
											type="button"
											class="eb-status-item"
											class:selected={isSelected}
											disabled={isUpdatingPause}
											on:click={() => selectPropertyStatus(opt.key)}
											role="menuitemradio"
											aria-checked={isSelected}
										>
											<span class="eb-status-item-left">
												<span class="eb-status-dot" style="background: {opt.dotColor};"></span>
												<span>{opt.label}</span>
											</span>
											<span class="eb-radio-ring" class:checked={isSelected}>
												{#if isSelected}
													<span class="eb-radio-core"></span>
												{/if}
											</span>
										</button>
									{/each}
								</div>
								<div class="eb-dropdown-note-box">
									<input
										type="text"
										class="eb-dropdown-note-input"
										placeholder="Nota breve opcional (ej. cliente, cita...)"
										bind:value={statusNoteInput}
										on:click|stopPropagation
									/>
								</div>
							</div>
						{/if}
					</div>

					<button
						type="button"
						class="eb-pill-btn"
						on:click={() => editProp(property.public_id)}
					>
						<i class="fa-regular fa-pen-to-square"></i>
						<span>Editar</span>
					</button>

					<button
						type="button"
						class="eb-pill-btn"
						class:eb-pill-muted={isPaused || isL2Property}
						disabled={isL2Property}
						on:click={findCustomers}
						title={isL2Property
							? 'En L2: pasa primero a L1 para compartir a leads'
							: isPaused
								? 'Propiedad no publicada: cámbiala a Publicada para difundir'
								: 'Buscar contactos Etapa 4 compatibles'}
					>
						<i class="fa-solid fa-users-viewfinder"></i>
						<span>Buscar Contactos</span>
					</button>
				</div>

				<div class="eb-toolbar-right">
					<button
						type="button"
						class="eb-pill-btn eb-pill-primary"
						disabled={isL2Property}
						on:click={openShareHubModal}
						title={isL2Property ? 'Pasa primero a L1 para compartir 1 a 1 con clientes' : 'Compartir propiedad'}
					>
						<i class="fa-solid fa-share-nodes"></i>
						<span>Compartir</span>
					</button>

					<button type="button" class="eb-pill-btn" on:click={actCancel}>
						<i class="fa-solid fa-arrow-left"></i>
						<span>Regresar</span>
					</button>
				</div>
			</div>
		</div>

		{#if isFromRadarL2}
			<div class="eb-colleague-banner">
				<div class="eb-colleague-info">
					<div class="eb-colleague-title">
						{#if isFromWA}
							{isL2Property ? '💬 RADAR L2 (Grupo WhatsApp)' : '🔒 Importada de Grupo WA → L1 (No publicada)'}
						{:else}
							{isL2Property ? '🔎 RADAR L2 (Bolsa EasyBroker)' : '🔒 Importada de Bolsa EB → L1 (No publicada)'}
						{/if}
						{#if property.inL1 && isL2Property}
							<span class="eb-l1-pill">✅ Ya en L1</span>
						{/if}
						{#if ebNeedsReconfirm}
							<span class="eb-warn-pill">⚠️ +30 días · Reconfirmar</span>
						{/if}
					</div>
					<div class="eb-colleague-meta">
						{#if isFromWA}
							<span>💬 {property.waGroupName || 'Grupo WA'}</span>
							{#if property.agentName}<span>👤 {property.agentName}</span>{/if}
							{#if property.agentPhone}<span>📞 {property.agentPhone}</span>{/if}
							{#if property.waContentType === 'flyer'}<span>🖼️ Flyer</span>{/if}
						{:else}
							<span>🏢 {property.agencyName || 'Inmobiliaria EB'}</span>
							{#if property.agentName}<span>👤 {property.agentName}</span>{/if}
							<span>🤝 Comisión compartida: {property.sharedCommissionPct || 50}%</span>
							{#if property.ebPublishedText}<span>🕒 {property.ebPublishedText}</span>{/if}
							{#if property.ebUrl}
								<a href={property.ebUrl} target="_blank" rel="noopener noreferrer" class="eb-ext-link">
									Ver ficha en EasyBroker ↗
								</a>
							{/if}
						{/if}
					</div>
				</div>
				<div class="eb-colleague-actions">
					<button type="button" class="eb-pill-btn eb-wa-btn" on:click={() => handleDetailColleagueWA('wa1')}>
						<i class="fa-brands fa-whatsapp"></i>
						<span>WA 1 · Pedir</span>
					</button>
					{#if ebNeedsReconfirm || property.waRequestedAtMs}
						<button type="button" class="eb-pill-btn eb-wa2-btn" on:click={() => handleDetailColleagueWA('wa2')}>
							<i class="fa-brands fa-whatsapp"></i>
							<span>WA 2 · Reconfirmar</span>
						</button>
					{/if}
					{#if isL2Property && !property.inL1}
						<button type="button" class="eb-pill-btn eb-l1-btn" disabled={ebBusy} on:click={handleDetailMoveToL1}>
							<span>➡️ Pasar a L1 (No publicada)</span>
						</button>
					{:else if property.inL1 || property.fromPropertiesEB || property.fromPropertiesWA}
						<button type="button" class="eb-pill-btn eb-ret-btn" disabled={ebBusy} on:click={handleDetailReturnToL2}>
							<span>↩️ Regresar a L2</span>
						</button>
					{/if}
				</div>
			</div>
		{/if}

		{#if isPaused}
			<div class="pause-quarantine-banner" role="alert">
				<div class="pause-banner-left">
					<span class="pause-banner-icon" style="background: {currentStatusMeta.dotColor};">⏸</span>
					<div class="pause-banner-info">
						<div class="pause-banner-title">
							ESTATUS: {currentStatusMeta.badgeText}
							{#if property.pauseReason && property.pauseReason !== currentStatusMeta.label}
								<span class="pause-reason-pill">{property.pauseReason}</span>
							{/if}
						</div>
						{#if property.pauseNote}
							<p class="pause-banner-note"><strong>Nota:</strong> {property.pauseNote}</p>
						{/if}
						<p class="pause-banner-meta">
							{#if property.pausedAt}
								Actualizada el {formatDate(Number(property.pausedAt))} ·
							{/if}
							Excluida de Copiloto IA, recomendaciones, difusiones y catálogo público de MatchHomeSite.
						</p>
					</div>
				</div>
				<button
					type="button"
					class="btn-reactivate-banner"
					disabled={isUpdatingPause}
					on:click={() => selectPropertyStatus('available')}
				>
					<i class={isUpdatingPause ? 'fa-solid fa-spinner fa-spin' : 'fa-solid fa-play'}></i>
					<span>{isUpdatingPause ? 'Publicando...' : 'Publicar de nuevo'}</span>
				</button>
			</div>
		{/if}

		<!-- Muestra la propieda seleccionada -->
		<div class="prop__ima__info" class:is-paused-card={isPaused}>
			<div class="prop__image">
				<p class="prop__clave">{property.public_id}</p>
				{#if isPaused}
					<span class="detail-paused-badge" style="background: {currentStatusMeta.dotColor};">
						⏸ {currentStatusMeta.badgeText}
					</span>
				{/if}
				<img
					src={property.title_image_thumb || '/placeholder-property.png'}
					alt={formatPropertyTitle(property)}
				/>
			</div>

			<div class="prop__card">
				<div class="prop__info">
					<div class="propTitle">
						<h1 class="title">
							{formatPropertyTitle(property)}
						</h1>
					</div>
					<div class="prop__price">
						<h2>Precio $ {toComaSep(property.price)}.</h2>
						<p class="alta__prop">Alta: {formatDate(Number(property.created_at))}</p>
					</div>
					{#if property.source === 'wa_group' || property.fromPropertiesWA}
						<div class="prop__captador_row">
							<span class="badge-syn-tag">
								💬 Grupo WA: {property.waGroupName || 'WhatsApp'}
							</span>
							{#if property.waContentType === 'flyer'}
								<span class="badge-comp-tag">🖼️ Flyer</span>
							{/if}
							{#if property.agentPhone}
								<a
									href="https://wa.me/52{String(property.agentPhone).replace(/\D/g, '')}"
									target="_blank"
									rel="noopener noreferrer"
									class="badge-phone-link"
								>
									👤 {property.agentName || 'Colega'} · 📞 {property.agentPhone} (WhatsApp)
								</a>
							{:else if property.agentName}
								<span class="badge-comp-tag">👤 {property.agentName}</span>
							{/if}
						</div>
					{:else if property.source === 'synergy' || property.procedencia?.startsWith('S') || property.companiaCaptadora || property.idCompaniaCaptadora}
						{@const procLabel = (property.procedencia || '').replace(/^Sinergia\s*/i, '').trim()}
						<div class="prop__captador_row">
							<span class="badge-syn-tag">
								🤝 {procLabel ? `${procLabel}: ` : ''}{property.nombreContactoCaptador || property.companiaCaptadora || property.idCompaniaCaptadora || 'Aliada'}{property.nombreContactoCaptador && (property.companiaCaptadora || property.idCompaniaCaptadora) && property.nombreContactoCaptador !== (property.companiaCaptadora || property.idCompaniaCaptadora) ? ` (${property.companiaCaptadora || property.idCompaniaCaptadora})` : ''}
							</span>
							{#if property.telefonoContactoCaptador}
								<a
									href="https://wa.me/52{String(property.telefonoContactoCaptador).replace(/\D/g, '')}"
									target="_blank"
									rel="noopener noreferrer"
									class="badge-phone-link"
								>
									📞 {property.telefonoContactoCaptador} (WhatsApp)
								</a>
							{/if}
						</div>
					{:else if property.source === 'direct' || (!property.public_id?.startsWith('EB-') && property.source !== 'easybroker')}
						<div class="prop__captador_row">
							<span class="badge-direct-tag">📝 Captura Directa (Manual)</span>
							{#if property.companiaCaptadora || property.idCompaniaCaptadora}
								<span class="badge-comp-tag">🏢 {property.companiaCaptadora || property.idCompaniaCaptadora}</span>
							{/if}
							{#if property.telefonoContactoCaptador}
								<a
									href="https://wa.me/52{String(property.telefonoContactoCaptador).replace(/\D/g, '')}"
									target="_blank"
									rel="noopener noreferrer"
									class="badge-phone-link"
								>
									📞 {property.telefonoContactoCaptador} (WhatsApp)
								</a>
							{/if}
						</div>
					{/if}
					<div class="prop__cont">
						<div class="prop__features">
							{#if property.property_type === 'Casa' || property.property_type === 'Departamento'}
								<span> {Number(property.bedrooms)} <i class="fa-solid fa-bed to__show"></i></span>
								<span> {Number(property.bathrooms)} <i class="fa-solid fa-bath to__show"></i></span>
								{#if property.half_bathrooms}
									<span>
										{Number(property.half_bathrooms)}
										<i class="fa-solid fa-toilet to__show"></i></span
									>
								{/if}
								{#if property.parking_spaces}
									<span>
										{Number(property.parking_spaces)}
										<i class="fa-solid fa-car-rear to__show"></i></span
									>
								{/if}
								<!-- <span> {Number($property.halfBathroom)} <i class="fa-solid fa-bath to__show"></i></span> -->

								<span
									>{Number(property.construction_size)} m²
									<i class="fa-solid fa-ruler-combined"></i></span
								>
								<span>{property.lot_size} m² <i class="fa-solid fa-chart-area"></i></span>
							{:else if property.property_type === 'Terreno'}
								<span>{property.lot_size} m² <i class="fa-solid fa-chart-area"></i></span>
							{/if}
						</div>
						<div class="prop__features">
							{#if formatZona(property)}
								<span title="Zona de la Ciudad">
									<i class="fa-sharp fa-regular fa-compass to__showR"></i>
									{formatZona(property)}
								</span>
							{/if}
							{#if tagToFeatures(property.tags).length > 0}
								<span title="Amenidades">
									<i class="fa-solid fa-tags to__showR"></i>
									{tagToFeatures(property.tags).join(', ')}
								</span>
							{/if}
							{#if !isL2Property}
								<button
									type="button"
									class="feature-pay-trigger"
									class:restricted={acceptedPaymentModesNormalized.length > 0}
									aria-expanded={showPaymentEditor}
									aria-label={paymentRestrictionTooltip}
									title={paymentRestrictionTooltip}
									on:click={() => (showPaymentEditor = !showPaymentEditor)}
								>
									<i class="fa-solid fa-money-check-dollar to__showR"></i>
									{#if paymentRestrictionShortText}
										<span>{paymentRestrictionShortText}</span>
									{/if}
								</button>
							{:else if paymentRestrictionShortText}
								<span class="feature-pay-badge" title={paymentRestrictionTooltip}>
									<i class="fa-solid fa-money-check-dollar to__showR"></i>
									{paymentRestrictionShortText}
								</span>
							{/if}
						</div>
						{#if !isL2Property && showPaymentEditor}
							<div class="prop-payment-popover">
								<span class="prop-payment-label">Restricción de pago:</span>
								<button
									type="button"
									class="pay-chip"
									class:active-cash={acceptedPaymentModesNormalized.length === 1 && acceptedPaymentModesNormalized[0] === 'contado'}
									disabled={isUpdatingPaymentModes}
									on:click={toggleOnlyCashProperty}
								>
									Solo contado
								</button>
								{#each modePays as mode}
									{@const isModeActive = acceptedPaymentModesNormalized.includes(normalizePaymentMode(mode))}
									<button
										type="button"
										class="pay-chip"
										class:active={isModeActive}
										disabled={isUpdatingPaymentModes}
										on:click={() => togglePropertyPaymentMode(mode)}
									>
										{mode}
									</button>
								{/each}
								{#if acceptedPaymentModesNormalized.length > 0}
									<button
										type="button"
										class="pay-chip pay-chip-clear"
										disabled={isUpdatingPaymentModes}
										on:click={() => saveAcceptedPaymentModes([])}
									>
										Quitar restricción
									</button>
								{:else}
									<span class="pay-mode-note">Sin restricción (acepta todas)</span>
								{/if}
								<button
									type="button"
									class="pay-popover-close"
									title="Cerrar"
									aria-label="Cerrar selector de pagos"
									on:click={() => (showPaymentEditor = false)}
								>
									✕
								</button>
							</div>
						{/if}
					</div>
				</div>
				<div class="actions">
					<i
						class="fa-regular fa-pen-to-square action-icon edit-icon"
						on:click={() => editProp(property.public_id)}
						on:keydown={() => {}}
						role="button"
						tabindex="0"
						aria-label="Editar propiedad"
						title="Editar propiedad"
					></i>

					<i
						class="fa-regular fa-trash-can action-icon delete-icon"
						on:click={() => deleProperty(property.public_id)}
						on:keydown={() => {}}
						role="button"
						tabindex="0"
						aria-label="Eliminar propiedad"
						title="Eliminar propiedad"
					></i>
				</div>
			</div>
		</div>
		<!-- Barra inferior reemplazada por la barra limpia superior estilo EasyBroker (#637) -->

		<!-- Muestra opciones para buscar contactos interesados (SOLO Etapa 4) -->
		{#if show__contacts}
			<div class="mainContainer">
				<div class="waba-dispatch-panel">
					<div class="waba-dispatch-top">
						<div class="waba-dispatch-title">
							<i class="fa-brands fa-whatsapp"></i>
							<span>Difusión de Propiedad · Etapa 4 (E4) · Alta ≤ 2 años</span>
						</div>
						<div class="waba-badges">
							<span class="waba-shield-badge">🔒 Solo Etapa 4 (E4)</span>
							<span class="waba-shield-badge">📅 Alta ≤ 2 años</span>
							{#if excludedOtherStagesCount > 0}
								<span
									class="waba-excluded-badge"
									title="Contactos de E1, E2, E3 (llamadas/form), Cierre, Post-Venta o Sinergias omitidos automáticamente"
								>
									{excludedOtherStagesCount} de otras etapas omitidos
								</span>
							{/if}
							{#if excludedTooOldCount > 0}
								<span
									class="waba-excluded-badge"
									title="Contactos en E4 con más de 2 años desde su fecha de alta omitidos automáticamente"
								>
									{excludedTooOldCount} con +2 años omitidos
								</span>
							{/if}
							{#if excludedSaturatedE4Count > 0}
								<span
									class="waba-excluded-badge"
									title="Contactos E4 con 3+ rondas de envío sin respuesta en espera de llamada de recalibración o cierre (candado anti-saturación #624)"
								>
									🛑 {excludedSaturatedE4Count} saturados (3+ s/r) omitidos
								</span>
							{/if}
						</div>
					</div>

					<!-- Switch Manual (1 a 1) vs Automático (API WhatsApp en 2° plano) -->
					<div class="mode-selector">
						<div class="switch-container">
							<span class="mode-label" class:active={!autoMode}>📱 Manual (1 a 1)</span>
							<label
								class="switch"
								title="Manual para pocos envíos (wa.me); Activar API WhatsApp cuando sean muchos"
							>
								<input type="checkbox" bind:checked={autoMode} />
								<span class="slider"></span>
							</label>
							<span class="mode-label api" class:active={autoMode}>🤖 API WhatsApp (2° plano)</span>
						</div>
						<div class="mode-description">
							{#if autoMode}
								<p>
									🚀 <strong>Modo API Automático:</strong> Envía en segundo plano con la plantilla aprobada
									<code>nuevo_inventario_match</code> sin abrir pestañas ni bloquear ATAIR.
								</p>
							{:else}
								<p>
									📱 <strong>Modo Manual (pocos envíos):</strong> Abre WhatsApp directo (<code>wa.me</code>) clic por clic desde tu cuenta con el enlace personalizado y guarda en bitácora sin consumir API.
								</p>
							{/if}
						</div>
						{#if !autoMode && contToRender.length >= 10 && contInterested !== 'Ya_Se_Envió'}
							<p class="many-hint">
								💡 Tienes {contToRender.length} prospectos E4 compatibles: si son demasiados para hacerlo manual, enciende el switch a <strong>API WhatsApp</strong>.
							</p>
						{/if}
					</div>
				</div>

				<div class="sect__Title">
					{#if contToRender.length === 0}
						<h1>No hay contactos en Etapa 4 (E4 · Alta ≤ 2 años) en esta vista</h1>
					{:else}
						<h1>{contToRender.length} — {msgToShow}</h1>
					{/if}

					<div class="opti__cont">
						{#each poroShowTo as list}
							<label>
								<input
									type="radio"
									bind:group={contInterested}
									value={list}
									on:change={listToRender}
								/>
								{list === 'Posobles_Interesados'
									? 'Posibles Interesados'
									: list.replaceAll('_', ' ')}
							</label>
						{/each}
					</div>
				</div>
			</div>

			<!-- Barra de acción para envío Manual o API en segundo plano -->
			{#if showBtn && contInterested !== 'Ya_Se_Envió' && contToRender.length > 0}
				{@const selectableCount = contToRender.filter((c) => !isContactQueued(c, $whatsappBroadcastStore.queuedKeys)).length}
				<div class="btn__send">
					<button
						id="Evio_prop_selec"
						class="send__Prop"
						class:auto-mode={autoMode}
						class:manual-mode={!autoMode}
						on:click={sendProperty}
						disabled={contCheck.length === 0 || (!autoMode && isManualSending)}
					>
						{#if autoMode}
							🚀 Enviar por API WhatsApp ({contCheck.length}
							{contCheck.length === 1 ? 'contacto' : 'contactos'})
						{:else if isManualSending}
							⏳ Abriendo WhatsApp...
						{:else if nextManualContact}
							📱 Enviar manual a {capitalize(nextManualContact.name || 'siguiente')} (faltan {pendingManualContacts.length})
						{:else}
							📱 Enviar manual ({contCheck.length}
							{contCheck.length === 1 ? 'contacto' : 'contactos'})
						{/if}
					</button>

					<label>
						<input
							type="checkbox"
							on:change={selectAll}
							checked={selectableCount > 0 && contCheck.length === selectableCount}
						/>
						Seleccionar todos ({contToRender.length})
					</label>
				</div>
			{/if}

			<div class="cards__container">
				{#each contToRender as cont (cont.id)}
					{@const queued = isContactQueued(cont, $whatsappBroadcastStore.queuedKeys)}
					{@const alreadySent = isContactSent(cont, $whatsappBroadcastStore.sentKeys, sentContactIdsForProp)}
					<div class="select__conts" class:sent={alreadySent}>
						{#if contInterested !== 'Ya_Se_Envió'}
							<input
								type="checkbox"
								value={cont}
								name={cont.id}
								class="form__contCheck"
								bind:group={contCheck}
								disabled={queued}
							/>
						{/if}
						{#if queued}
							<div class="queued-indicator">⏳ En cola 2° plano...</div>
						{:else if alreadySent}
							<div class="sent-indicator">✅ Enviado</div>
						{/if}
						<CardContact {cont} />
					</div>
				{/each}
			</div>
		{/if}
	</div>
</div>

{#if showPhonePopup}
	<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
	<!-- svelte-ignore a11y-click-events-have-key-events -->
	<div 
		class="popup-backdrop" 
		on:click={closePhonePopup} 
		on:keydown={(e) => e.key === 'Escape' && closePhonePopup()}
		role="dialog" 
		aria-modal="true"
		tabindex="-1"
	>
		<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
		<div 
			class="popup-card" 
			on:click|stopPropagation={() => {}} 
			on:keydown|stopPropagation={() => {}} 
			role="document"
		>
			<div class="popup-header">
				<div class="popup-title-group">
					<i class="fa-brands fa-whatsapp popup-wa-icon"></i>
					<h3>Enviar por WhatsApp</h3>
				</div>
				<button class="popup-close-btn" on:click={closePhonePopup} aria-label="Cerrar">
					<i class="fa-solid fa-xmark"></i>
				</button>
			</div>

			<div class="popup-prop-badge">
				<span class="popup-prop-id">{property.public_id}</span>
				<span class="popup-prop-name">
					{formatPropertyTitle(property)}
				</span>
			</div>

			<div class="popup-body">
				<div class="popup-field">
					<label for="custom-phone">Número de WhatsApp (10 dígitos) *</label>
					<div class="input-with-icon">
						<i class="fa-solid fa-phone input-icon"></i>
						<input
							id="custom-phone"
							type="tel"
							placeholder="Ej: 6141234567"
							bind:value={customPhone}
							maxlength="15"
							on:keydown={(e) => e.key === 'Enter' && sendCustomWhatsApp()}
						/>
					</div>
				</div>

				<div class="popup-field">
					<label for="custom-name">Nombre del Contacto (Opcional)</label>
					<div class="input-with-icon">
						<i class="fa-solid fa-user input-icon"></i>
						<input
							id="custom-name"
							type="text"
							placeholder="Ej: Juan Pérez"
							bind:value={customName}
							on:keydown={(e) => e.key === 'Enter' && sendCustomWhatsApp()}
						/>
					</div>
				</div>

				<!-- Vista previa del enlace de propuesta -->
				<div class="popup-link-box">
					<span class="link-label">Enlace a compartir:</span>
					<div class="link-display">
						<code>
							{property?.public_id ? getProposalUrl(property.public_id, customName.trim() || null) : (property?.public_url || 'https://matchhome.vercel.app')}
						</code>
						<button class="copy-btn" class:copied={copySuccess} on:click={copyCustomLink} title="Copiar enlace">
							<i class={copySuccess ? "fa-solid fa-check" : "fa-regular fa-copy"}></i>
							<span>{copySuccess ? "¡Copiado!" : "Copiar"}</span>
						</button>
					</div>
				</div>
			</div>

			<div class="popup-actions">
				<button class="btn-cancel" on:click={closePhonePopup}>
					Cancelar
				</button>
				<button class="btn-send-wa" on:click={sendCustomWhatsApp}>
					<i class="fa-brands fa-whatsapp"></i>
					Abrir WhatsApp
				</button>
			</div>
		</div>
	</div>
{/if}

{#if showSocialPopup}
	<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
	<!-- svelte-ignore a11y-click-events-have-key-events -->
	<div
		class="popup-backdrop"
		on:click={closeSocialSharePopup}
		on:keydown={(e) => e.key === 'Escape' && closeSocialSharePopup()}
		role="dialog"
		aria-modal="true"
		tabindex="-1"
	>
		<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
		<div
			class="popup-card social-popup-card"
			on:click|stopPropagation={() => {}}
			on:keydown|stopPropagation={() => {}}
			role="document"
		>
			<div class="popup-header">
				<div class="popup-title-group">
					<i class="fa-brands fa-facebook popup-fb-icon"></i>
					<i class="fa-brands fa-instagram popup-ig-icon"></i>
					<h3>Compartir en Facebook, Grupos e Instagram</h3>
				</div>
				<button class="popup-close-btn" on:click={closeSocialSharePopup} aria-label="Cerrar">
					<i class="fa-solid fa-xmark"></i>
				</button>
			</div>

			<div class="popup-prop-badge">
				<span class="popup-prop-id">{property.public_id}</span>
				<span class="popup-prop-name">
					{formatPropertyTitle(property)} — ${toComaSep(Number(property.price || 0))}
				</span>
			</div>

			<div class="popup-body">
				<div class="social-tip-banner">
					<i class="fa-solid fa-circle-info"></i>
					<span>
						Al tocar cualquier botón de abajo, <strong>se copia automáticamente el texto comercial</strong> a tu portapapeles. En la ventana de Facebook podrás elegir arriba <strong>"Compartir en un grupo"</strong> o en tu muro y solo presionar <strong>Ctrl + V</strong> (Pegar).
					</span>
				</div>

				<div class="popup-field">
					<div class="social-label-row">
						<label for="social-share-textarea">Texto Comercial para la Publicación (Editable):</label>
						<button
							type="button"
							class="copy-btn"
							class:copied={socialCopySuccess}
							on:click={() => copySocialTextToClipboard()}
						>
							<i class={socialCopySuccess ? 'fa-solid fa-check' : 'fa-regular fa-copy'}></i>
							<span>{socialCopySuccess ? '¡Texto Copiado!' : 'Copiar Texto'}</span>
						</button>
					</div>
					<textarea
						id="social-share-textarea"
						class="social-textarea"
						rows="5"
						bind:value={socialShareText}
					></textarea>
				</div>

				{#if socialToastMsg}
					<div class="social-toast-box">
						{socialToastMsg}
					</div>
				{/if}

				<div class="popup-link-box">
					<span class="link-label">Ficha Pública con Vista Previa (OpenGraph):</span>
					<div class="link-display">
						<code>{getPublicSocialUrl(property)}</code>
						{#if property.title_image_thumb}
							<a
								href={property.title_image_thumb}
								target="_blank"
								rel="noopener noreferrer"
								class="copy-btn"
								title="Ver / Guardar foto principal para Instagram"
							>
								<i class="fa-regular fa-image"></i>
								<span>Foto Portada</span>
							</a>
						{/if}
					</div>
				</div>

				<div class="social-actions-grid">
					<button type="button" class="btn-social-fb" on:click={shareOnFacebookAndGroups}>
						<i class="fa-brands fa-facebook"></i>
						<div class="btn-social-text">
							<strong>Compartir en Facebook o en un Grupo</strong>
							<small>Abre ventana oficial (elige Muro, Página o Grupo) + Auto-copia texto</small>
						</div>
					</button>

					<button type="button" class="btn-social-groups" on:click={shareInFacebookGroupsFeed}>
						<i class="fa-solid fa-users"></i>
						<div class="btn-social-text">
							<strong>Ir directo a Mis Grupos de Facebook</strong>
							<small>Ideal para publicar directo en "Casas en Venta y Renta en Chihuahua"</small>
						</div>
					</button>

					<button type="button" class="btn-social-meta" on:click={shareOnMetaPageAndInstagram}>
						<i class="fa-brands fa-instagram"></i>
						<div class="btn-social-text">
							<strong>Publicar en Match Home (FB + Instagram @matchhome.mx)</strong>
							<small>Abre Meta Business Suite para publicación simultánea en ambas redes</small>
						</div>
					</button>

					<button type="button" class="btn-social-marketplace" on:click={openMarketplacePopup}>
						<i class="fa-solid fa-store"></i>
						<div class="btn-social-text">
							<strong>Publicar en Facebook Marketplace (Perfil Personal)</strong>
							<small>Copy limpio sin links penalizados + fotos MH/EB/S1 listas para subir</small>
						</div>
					</button>
				</div>
			</div>

			<div class="popup-actions">
				<button class="btn-cancel" on:click={closeSocialSharePopup}>
					Cerrar
				</button>
			</div>
		</div>
	</div>
{/if}

<!-- POPUP ASISTIDO PARA PUBLICAR EN FACEBOOK MARKETPLACE (Claudia / Perfil Personal) -->
{#if showMarketplacePopup}
	<div
		class="popup-backdrop"
		on:click={closeMarketplacePopup}
		on:keydown={(e) => e.key === 'Escape' && closeMarketplacePopup()}
		role="button"
		tabindex="0"
		aria-label="Cerrar asistente de Marketplace"
	>
		<div
			class="popup-card marketplace-popup-card"
			on:click|stopPropagation
			on:keydown|stopPropagation
			role="document"
		>
			<div class="popup-header">
				<div class="popup-title-group">
					<i class="fa-solid fa-store popup-mp-icon"></i>
					<h3>Publicar en Facebook Marketplace</h3>
				</div>
				<button class="popup-close-btn" on:click={closeMarketplacePopup} aria-label="Cerrar">
					<i class="fa-solid fa-xmark"></i>
				</button>
			</div>

			<div class="popup-prop-badge">
				<span class="popup-prop-id">{property.public_id}</span>
				<span class="popup-prop-name">
					{marketplacePkg.title} — ${toComaSep(Number(property.price || 0))}
				</span>
			</div>

			<div class="popup-body">
				<!-- Recordatorio obligatorio de Perfil Personal -->
				<div class="mp-personal-alert">
					<i class="fa-solid fa-user-shield"></i>
					<div>
						<strong>Recordatorio para Claudia: usa tu Perfil Personal de Facebook</strong>
						<span>
							Publica siempre desde tu <strong>perfil personal</strong> (NO como Página ni Perfil Adicional) para que Marketplace apruebe la publicación de inmueble sin bloqueos.
						</span>
					</div>
				</div>

				<!-- Semáforo de elegibilidad (MH / EB / S1 vs S2 / S3) -->
				<div
					class="mp-eligibility-badge"
					class:allowed={marketplaceEligibility.allowed}
					class:blocked={!marketplaceEligibility.allowed}
				>
					<i
						class={marketplaceEligibility.allowed
							? 'fa-solid fa-circle-check'
							: 'fa-solid fa-ban'}
					></i>
					<div class="mp-eligibility-text">
						<strong>{marketplaceEligibility.label}</strong>
						{#if !marketplaceEligibility.allowed && marketplaceEligibility.reason}
							<small>{marketplaceEligibility.reason}</small>
						{:else}
							<small>Autorizada para difusión pública en Marketplace con copy libre de enlaces y marcas de terceros.</small>
						{/if}
					</div>
				</div>

				<!-- Resumen rápido de campos para llenar el formulario -->
				<div class="mp-fields-box">
					<div class="mp-fields-header">
						<span class="link-label">Datos rápidos para el formulario de Marketplace</span>
						<div class="mp-quick-copy-row">
							<button
								type="button"
								class="copy-btn"
								class:copied={marketplaceTitleCopied}
								on:click={() => copyMarketplaceField(marketplacePkg.title, 'title')}
							>
								<i class={marketplaceTitleCopied ? 'fa-solid fa-check' : 'fa-regular fa-copy'}></i>
								<span>{marketplaceTitleCopied ? 'Título copiado' : 'Copiar título'}</span>
							</button>
							{#if marketplacePkg.price > 0}
								<button
									type="button"
									class="copy-btn"
									class:copied={marketplacePriceCopied}
									on:click={() => copyMarketplaceField(String(marketplacePkg.price), 'price')}
								>
									<i class={marketplacePriceCopied ? 'fa-solid fa-check' : 'fa-regular fa-copy'}></i>
									<span>{marketplacePriceCopied ? 'Precio copiado' : 'Copiar precio'}</span>
								</button>
							{/if}
						</div>
					</div>
					<div class="mp-chips-grid">
						<span class="mp-chip"><strong>Operación:</strong> {marketplacePkg.operation}</span>
						<span class="mp-chip"><strong>Tipo:</strong> {marketplacePkg.propertyType}</span>
						<span class="mp-chip">
							<strong>Precio:</strong>
							{marketplacePkg.price > 0 ? `$${toComaSep(marketplacePkg.price)}` : 'Consultar'}
						</span>
						{#if marketplacePkg.bedrooms > 0}
							<span class="mp-chip"><strong>Recámaras:</strong> {marketplacePkg.bedrooms}</span>
						{/if}
						{#if marketplacePkg.bathrooms > 0}
							<span class="mp-chip"><strong>Baños:</strong> {marketplacePkg.bathrooms}</span>
						{/if}
						{#if marketplacePkg.constructionM2 > 0}
							<span class="mp-chip"><strong>Const.:</strong> {marketplacePkg.constructionM2} m²</span>
						{/if}
						{#if marketplacePkg.lotM2 > 0}
							<span class="mp-chip"><strong>Terreno:</strong> {marketplacePkg.lotM2} m²</span>
						{/if}
						{#if marketplacePkg.location}
							<span class="mp-chip"><strong>Colonia:</strong> {marketplacePkg.location}</span>
						{/if}
					</div>
				</div>

				<!-- Copy limpio sin links penalizados -->
				<div class="popup-field">
					<div class="social-label-row">
						<label for="mp-copy-textarea">Copy Limpio (Sin links penalizados ni agencias):</label>
						<button
							type="button"
							class="copy-btn"
							class:copied={marketplaceCopySuccess}
							on:click={() => copyMarketplaceText()}
						>
							<i class={marketplaceCopySuccess ? 'fa-solid fa-check' : 'fa-regular fa-copy'}></i>
							<span>{marketplaceCopySuccess ? '¡Copy Copiado!' : 'Copiar Copy'}</span>
						</button>
					</div>
					<textarea
						id="mp-copy-textarea"
						class="social-textarea"
						rows="6"
						bind:value={marketplaceCopyText}
					></textarea>
				</div>

				{#if marketplaceToastMsg}
					<div class="social-toast-box">
						{marketplaceToastMsg}
					</div>
				{/if}

				<!-- Galería de fotos limpias (solo si MH / EB / S1) -->
				{#if marketplaceEligibility.allowed}
					<div class="mp-photos-section">
						<div class="social-label-row">
							<span class="link-label">
								Fotos limpias ({selectedPhotoUrls.size} de {marketplacePhotos.length} seleccionadas)
							</span>
							{#if marketplacePhotos.length > 0}
								<div class="mp-photo-tools">
									<button type="button" class="copy-btn" on:click={selectAllMarketplacePhotos}>
										Todas
									</button>
									<button type="button" class="copy-btn" on:click={clearMarketplacePhotos}>
										Ninguna
									</button>
								</div>
							{/if}
						</div>

						{#if marketplacePhotos.length > 0}
							<div class="mp-photos-grid">
								{#each marketplacePhotos as photoUrl, idx}
									{@const isSelected = selectedPhotoUrls.has(photoUrl)}
									<div class="mp-photo-card" class:selected={isSelected}>
										<button
											type="button"
											class="mp-photo-thumb-btn"
											on:click={() => toggleMarketplacePhoto(photoUrl)}
											title={isSelected ? 'Quitar de descarga' : 'Incluir en descarga'}
										>
											<img src={photoUrl} alt={`Foto ${idx + 1} de ${property.public_id}`} />
											<span class="mp-photo-check">
												<i class={isSelected ? 'fa-solid fa-check' : 'fa-regular fa-circle'}></i>
											</span>
											<span class="mp-photo-num">#{idx + 1}</span>
										</button>
										<a
											href={photoUrl}
											target="_blank"
											rel="noopener noreferrer"
											class="mp-photo-open"
											title="Abrir imagen original en nueva pestaña"
										>
											<i class="fa-solid fa-arrow-up-right-from-square"></i>
										</a>
									</div>
								{/each}
							</div>

							<button
								type="button"
								class="btn-mp-download"
								disabled={marketplaceDownloading || selectedPhotoUrls.size === 0}
								on:click={downloadSelectedMarketplacePhotos}
							>
								<i class={marketplaceDownloading ? 'fa-solid fa-spinner fa-spin' : 'fa-solid fa-download'}></i>
								<span>
									{marketplaceDownloading
										? 'Descargando fotos...'
										: `Descargar ${selectedPhotoUrls.size} foto${selectedPhotoUrls.size === 1 ? '' : 's'} limpia${selectedPhotoUrls.size === 1 ? '' : 's'}`}
								</span>
							</button>
						{:else}
							<div class="mp-no-photos">
								No se detectaron URLs de fotos en esta propiedad. Verifica la galería en Editar propiedad.
							</div>
						{/if}
					</div>
				{/if}

				<!-- Acción principal 1-clic -->
				<div class="mp-cta-wrap">
					<button
						type="button"
						class="btn-mp-primary"
						disabled={!marketplaceEligibility.allowed}
						on:click={copyAndOpenMarketplace}
					>
						<i class="fa-solid fa-store"></i>
						<div class="btn-social-text">
							<strong>Copiar Copy y Abrir Marketplace (Inmuebles)</strong>
							<small>
								{marketplaceEligibility.allowed
									? 'Copia el texto limpio, registra en bitácora y abre el formulario oficial en Facebook'
									: 'Bloqueado para propiedades S2/S3 o sin clasificación MH/EB/S1'}
							</small>
						</div>
					</button>
					<a
						href={MARKETPLACE_CREATE_GENERAL_URL}
						target="_blank"
						rel="noopener noreferrer"
						class="mp-fallback-link"
					>
						Si el enlace directo falla en tu navegador, abre facebook.com/marketplace/create →
					</a>
				</div>
			</div>

			<div class="popup-actions">
				<button class="btn-cancel" on:click={closeMarketplacePopup}>
					Cerrar
				</button>
			</div>
		</div>
	</div>
{/if}

<!-- MODAL UNIFICADO COMPARTIR ANUNCIO ESTILO EASYBROKER (#637) -->
{#if showShareHubModal}
	<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
	<!-- svelte-ignore a11y-click-events-have-key-events -->
	<div
		class="popup-backdrop"
		on:click={closeShareHubModal}
		on:keydown={(e) => e.key === 'Escape' && closeShareHubModal()}
		role="dialog"
		aria-modal="true"
		tabindex="-1"
	>
		<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
		<div
			class="popup-card eb-share-modal"
			on:click|stopPropagation={() => {}}
			on:keydown|stopPropagation={() => {}}
			role="document"
		>
			<div class="popup-header">
				<div class="popup-title-group">
					<i class="fa-solid fa-share-nodes eb-share-icon"></i>
					<h3>Compartir anuncio</h3>
				</div>
				<button class="popup-close-btn" on:click={closeShareHubModal} aria-label="Cerrar">
					<i class="fa-solid fa-xmark"></i>
				</button>
			</div>

			<div class="eb-share-tabs" role="tablist">
				<button
					type="button"
					role="tab"
					aria-selected={shareHubTab === 'con_datos'}
					class="eb-share-tab"
					class:active={shareHubTab === 'con_datos'}
					on:click={() => {
						shareHubTab = 'con_datos';
						shareHubFeedback = '';
					}}
				>
					Con mis datos
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={shareHubTab === 'colegas'}
					class="eb-share-tab"
					class:active={shareHubTab === 'colegas'}
					on:click={() => {
						shareHubTab = 'colegas';
						shareHubFeedback = '';
					}}
				>
					Para colegas
				</button>
			</div>

			<p class="eb-share-mode-hint">
				{#if shareHubTab === 'con_datos'}
					Incluye tu enlace personalizado y datos de contacto Match Home.
				{:else}
					Ficha limpia y neutra (sin tu teléfono ni email personal) para compartir comisión con colegas.
				{/if}
			</p>

			{#if isFromRadarL2}
			<div class="eb-colleague-banner">
				<div class="eb-colleague-info">
					<div class="eb-colleague-title">
						{#if isFromWA}
							{isL2Property ? '💬 RADAR L2 (Grupo WhatsApp)' : '🔒 Importada de Grupo WA → L1 (No publicada)'}
						{:else}
							{isL2Property ? '🔎 RADAR L2 (Bolsa EasyBroker)' : '🔒 Importada de Bolsa EB → L1 (No publicada)'}
						{/if}
						{#if property.inL1 && isL2Property}
							<span class="eb-l1-pill">✅ Ya en L1</span>
						{/if}
						{#if ebNeedsReconfirm}
							<span class="eb-warn-pill">⚠️ +30 días · Reconfirmar</span>
						{/if}
					</div>
					<div class="eb-colleague-meta">
						{#if isFromWA}
							<span>💬 {property.waGroupName || 'Grupo WA'}</span>
							{#if property.agentName}<span>👤 {property.agentName}</span>{/if}
							{#if property.agentPhone}<span>📞 {property.agentPhone}</span>{/if}
							{#if property.waContentType === 'flyer'}<span>🖼️ Flyer</span>{/if}
						{:else}
							<span>🏢 {property.agencyName || 'Inmobiliaria EB'}</span>
							{#if property.agentName}<span>👤 {property.agentName}</span>{/if}
							<span>🤝 Comisión compartida: {property.sharedCommissionPct || 50}%</span>
							{#if property.ebPublishedText}<span>🕒 {property.ebPublishedText}</span>{/if}
							{#if property.ebUrl}
								<a href={property.ebUrl} target="_blank" rel="noopener noreferrer" class="eb-ext-link">
									Ver ficha en EasyBroker ↗
								</a>
							{/if}
						{/if}
					</div>
				</div>
				<div class="eb-colleague-actions">
					<button type="button" class="eb-pill-btn eb-wa-btn" on:click={() => handleDetailColleagueWA('wa1')}>
						<i class="fa-brands fa-whatsapp"></i>
						<span>WA 1 · Pedir</span>
					</button>
					{#if ebNeedsReconfirm || property.waRequestedAtMs}
						<button type="button" class="eb-pill-btn eb-wa2-btn" on:click={() => handleDetailColleagueWA('wa2')}>
							<i class="fa-brands fa-whatsapp"></i>
							<span>WA 2 · Reconfirmar</span>
						</button>
					{/if}
					{#if isL2Property && !property.inL1}
						<button type="button" class="eb-pill-btn eb-l1-btn" disabled={ebBusy} on:click={handleDetailMoveToL1}>
							<span>➡️ Pasar a L1 (No publicada)</span>
						</button>
					{:else if property.inL1 || property.fromPropertiesEB || property.fromPropertiesWA}
						<button type="button" class="eb-pill-btn eb-ret-btn" disabled={ebBusy} on:click={handleDetailReturnToL2}>
							<span>↩️ Regresar a L2</span>
						</button>
					{/if}
				</div>
			</div>
		{/if}

		{#if isPaused}
				<div class="eb-share-private-notice">
					🔒 Estatus actual: <strong>{currentStatusMeta.label}</strong> · Solo visible para quien reciba el enlace personalizado (oculta del catálogo público, FB/IG y Marketplace).
				</div>
			{/if}

			<div class="eb-share-grid">
				<button type="button" class="eb-share-action-btn" on:click={launchShareHubWhatsApp}>
					<i class="fa-brands fa-whatsapp eb-ic-wa"></i>
					<span>WhatsApp</span>
				</button>

				<button type="button" class="eb-share-action-btn" on:click={copyShareHubLink}>
					<i class="fa-solid fa-link"></i>
					<span>Copiar enlace</span>
				</button>

				<button
					type="button"
					class="eb-share-action-btn"
					disabled={isPaused}
					on:click={launchShareHubSocial}
				>
					<i class="fa-brands fa-facebook eb-ic-fb"></i>
					<span>Facebook / IG</span>
				</button>

				<button
					type="button"
					class="eb-share-action-btn"
					disabled={isPaused}
					on:click={launchShareHubMarketplace}
				>
					<i class="fa-solid fa-store eb-ic-mp"></i>
					<span>
						Marketplace
						{#if !marketplaceEligibility.allowed}
							<small class="eb-tag-warn">(S2/S3)</small>
						{/if}
					</span>
				</button>

				<button type="button" class="eb-share-action-btn" on:click={copyShareHubText}>
					<i class="fa-regular fa-copy"></i>
					<span>Copiar ficha texto</span>
				</button>

				<button type="button" class="eb-share-action-btn" on:click={followLink}>
					<i class="fa-solid fa-arrow-up-right-from-square"></i>
					<span>Ver anuncio</span>
				</button>
			</div>

			{#if shareHubFeedback}
				<div class="social-toast-box">{shareHubFeedback}</div>
			{/if}

			<div class="popup-actions">
				<button type="button" class="btn-cancel" on:click={closeShareHubModal}>
					Cerrar
				</button>
			</div>
		</div>
	</div>
{/if}

<!-- MODAL PARA PAUSAR / ENVIAR A CUARENTENA LA PROPIEDAD (#614) -->
{#if showPauseModal}
	<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
	<!-- svelte-ignore a11y-click-events-have-key-events -->
	<div
		class="popup-backdrop"
		on:click={closePauseModal}
		on:keydown={(e) => e.key === 'Escape' && closePauseModal()}
		role="dialog"
		aria-modal="true"
		tabindex="-1"
	>
		<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
		<div
			class="popup-card pause-popup-card"
			on:click|stopPropagation={() => {}}
			on:keydown|stopPropagation={() => {}}
			role="document"
		>
			<div class="popup-header">
				<div class="popup-title-group">
					<i class="fa-solid fa-pause popup-pause-icon"></i>
					<h3>Pausar Propiedad (Cuarentena)</h3>
				</div>
				<button class="popup-close-btn" on:click={closePauseModal} aria-label="Cerrar">
					<i class="fa-solid fa-xmark"></i>
				</button>
			</div>

			<div class="popup-prop-badge">
				<span class="popup-prop-id">{property.public_id}</span>
				<span class="popup-prop-name">{formatPropertyTitle(property)}</span>
			</div>

			<div class="popup-body">
				<div class="pause-impact-info">
					<i class="fa-solid fa-shield-halved"></i>
					<span>
						Al pausarla, la propiedad <strong>no se elimina</strong> ni pierde su historial, pero queda excluida de
						<strong>Copiloto IA, recomendaciones, difusiones, Marketplace y del catálogo público de MatchHomeSite</strong>
						hasta que la reactives.
					</span>
				</div>

				<div class="popup-field">
					<span class="link-label">Motivo de pausa *</span>
					<div class="pause-reasons-grid">
						{#each PROPERTY_PAUSE_REASONS as reason}
							<label class="pause-reason-option" class:selected={selectedPauseReason === reason}>
								<input
									type="radio"
									name="pause-reason"
									value={reason}
									bind:group={selectedPauseReason}
								/>
								<span>{reason}</span>
							</label>
						{/each}
					</div>
				</div>

				<div class="popup-field">
					<label for="pause-note-input">Nota opcional</label>
					<textarea
						id="pause-note-input"
						class="social-textarea"
						rows="3"
						placeholder="Ej. Comprador en trámite de crédito bancario, firma estimada 15 de diciembre..."
						bind:value={pauseNoteInput}
					></textarea>
				</div>
			</div>

			<div class="popup-actions">
				<button type="button" class="btn-cancel" disabled={isUpdatingPause} on:click={closePauseModal}>
					Cancelar
				</button>
				<button
					type="button"
					class="btn-confirm-pause"
					disabled={isUpdatingPause}
					on:click={confirmPauseProperty}
				>
					<i class={isUpdatingPause ? 'fa-solid fa-spinner fa-spin' : 'fa-solid fa-pause'}></i>
					<span>{isUpdatingPause ? 'Pausando...' : 'Confirmar pausa'}</span>
				</button>
			</div>
		</div>
	</div>
{/if}

<EbColleaguePhoneModal
	open={ebPhoneModalOpen}
	{property}
	mode={ebPhoneModalMode}
	onClose={() => (ebPhoneModalOpen = false)}
	onSent={({ phone, mode, nowMs }) => {
		property = {
			...property,
			agentPhone: phone,
			...(mode === 'wa1' ? { waRequestedAtMs: nowMs } : { waReconfirmedAtMs: nowMs })
		};
	}}
/>

<style>
	/* POPUP MODAL STYLES (ATAIR Brand Identity) */
	.popup-backdrop {
		position: fixed;
		top: 0;
		left: 0;
		width: 100vw;
		height: 100vh;
		background: rgba(0, 0, 0, 0.75);
		backdrop-filter: blur(4px);
		display: flex;
		align-items: center;
		justify-content: center;
		z-index: 9999;
		padding: 1rem;
		overflow-y: auto;
		box-sizing: border-box;
		animation: popupFadeIn 0.2s ease-out;
	}

	@keyframes popupFadeIn {
		from { opacity: 0; }
		to { opacity: 1; }
	}

	.popup-card {
		background: rgb(45, 45, 45);
		border: 1px solid rgba(255, 255, 255, 0.15);
		border-radius: 12px;
		width: 100%;
		max-width: 480px;
		padding: 1.5rem;
		color: #ffffff;
		box-shadow: 0 20px 40px rgba(0, 0, 0, 0.6);
		display: flex;
		flex-direction: column;
		gap: 1.2rem;
		box-sizing: border-box;
		animation: popupScaleUp 0.25s cubic-bezier(0.16, 1, 0.3, 1);
	}

	.social-popup-card {
		max-width: 560px;
		max-height: 88vh;
		overflow: hidden;
		margin: auto;
		padding: 1.15rem 1.35rem;
		gap: 0.75rem;
	}

	.social-popup-card .popup-header,
	.social-popup-card .popup-prop-badge,
	.social-popup-card .popup-actions {
		flex-shrink: 0;
	}

	.social-popup-card .popup-body {
		flex: 1 1 auto;
		min-height: 0;
		overflow-y: auto;
		padding-right: 0.35rem;
		gap: 0.75rem;
	}

	.popup-fb-icon {
		font-size: 1.45rem;
		color: #1877f2;
	}

	.popup-ig-icon {
		font-size: 1.45rem;
		color: #e1306c;
	}

	.social-tip-banner {
		background: rgba(24, 119, 242, 0.14);
		border: 1px solid rgba(56, 189, 248, 0.35);
		border-radius: 8px;
		padding: 0.65rem 0.85rem;
		font-size: 0.82rem;
		line-height: 1.4;
		color: #e0f2fe;
		display: flex;
		align-items: flex-start;
		gap: 0.6rem;
	}

	.social-tip-banner i {
		color: #38bdf8;
		font-size: 1rem;
		margin-top: 0.12rem;
	}

	.social-label-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
	}

	.social-textarea {
		width: 100%;
		padding: 0.7rem 0.85rem;
		background: rgb(26, 26, 26);
		border: 1px solid rgba(255, 255, 255, 0.18);
		border-radius: 8px;
		color: #f8fafc;
		font-size: 0.85rem;
		line-height: 1.45;
		font-family: inherit;
		resize: vertical;
		box-sizing: border-box;
	}

	.social-textarea:focus {
		outline: none;
		border-color: #38bdf8;
		box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.25);
	}

	.social-toast-box {
		background: rgba(22, 101, 52, 0.35);
		border: 1px solid rgba(34, 197, 94, 0.5);
		color: #bbf7d0;
		font-size: 0.82rem;
		padding: 0.55rem 0.75rem;
		border-radius: 8px;
		font-weight: 500;
	}

	.social-actions-grid {
		display: flex;
		flex-direction: column;
		gap: 0.65rem;
		margin-top: 0.2rem;
	}

	.btn-social-fb,
	.btn-social-groups,
	.btn-social-meta {
		width: 100%;
		border: none;
		border-radius: 10px;
		padding: 0.75rem 1rem;
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 0.85rem;
		text-align: left;
		color: #ffffff;
		transition: transform 0.18s ease, box-shadow 0.18s ease, filter 0.18s ease;
	}

	.btn-social-fb {
		background: linear-gradient(135deg, #1877f2, #0d5bd9);
		box-shadow: 0 4px 14px rgba(24, 119, 242, 0.35);
	}

	.btn-social-groups {
		background: linear-gradient(135deg, #0284c7, #0369a1);
		box-shadow: 0 4px 14px rgba(2, 132, 199, 0.3);
	}

	.btn-social-meta {
		background: linear-gradient(135deg, #833ab4, #fd1d1d 55%, #fcb045);
		box-shadow: 0 4px 14px rgba(225, 48, 108, 0.35);
	}

	.btn-social-marketplace {
		width: 100%;
		border: none;
		border-radius: 10px;
		padding: 0.75rem 1rem;
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 0.85rem;
		text-align: left;
		color: #ffffff;
		background: linear-gradient(135deg, #0d9488, #0f766e);
		box-shadow: 0 4px 14px rgba(13, 148, 136, 0.35);
		transition: transform 0.18s ease, box-shadow 0.18s ease, filter 0.18s ease;
	}

	.btn-social-marketplace i {
		font-size: 1.5rem;
		min-width: 1.6rem;
		text-align: center;
	}

	.btn-social-fb:hover,
	.btn-social-groups:hover,
	.btn-social-meta:hover,
	.btn-social-marketplace:hover {
		transform: translateY(-2px);
		filter: brightness(1.07);
	}

	/* MARKETPLACE MODAL STYLES */
	.marketplace-popup-card {
		max-width: 640px;
		max-height: 90vh;
		overflow: hidden;
		margin: auto;
		padding: 1.15rem 1.35rem;
		gap: 0.75rem;
	}

	.marketplace-popup-card .popup-header,
	.marketplace-popup-card .popup-prop-badge,
	.marketplace-popup-card .popup-actions {
		flex-shrink: 0;
	}

	.marketplace-popup-card .popup-body {
		flex: 1 1 auto;
		min-height: 0;
		overflow-y: auto;
		padding-right: 0.35rem;
		gap: 0.75rem;
	}

	.popup-mp-icon {
		font-size: 1.45rem;
		color: #2dd4bf;
	}

	.mp-personal-alert {
		background: rgba(245, 158, 11, 0.14);
		border: 1px solid rgba(251, 191, 36, 0.45);
		border-radius: 8px;
		padding: 0.65rem 0.85rem;
		display: flex;
		align-items: flex-start;
		gap: 0.65rem;
		font-size: 0.82rem;
		line-height: 1.4;
		color: #fef3c7;
	}

	.mp-personal-alert i {
		color: #fbbf24;
		font-size: 1.05rem;
		margin-top: 0.15rem;
	}

	.mp-personal-alert div {
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
	}

	.mp-eligibility-badge {
		border-radius: 8px;
		padding: 0.6rem 0.85rem;
		display: flex;
		align-items: flex-start;
		gap: 0.65rem;
		font-size: 0.83rem;
		line-height: 1.35;
	}

	.mp-eligibility-badge.allowed {
		background: rgba(22, 101, 52, 0.28);
		border: 1px solid rgba(34, 197, 94, 0.45);
		color: #dcfce7;
	}

	.mp-eligibility-badge.allowed i {
		color: #4ade80;
		font-size: 1.05rem;
		margin-top: 0.1rem;
	}

	.mp-eligibility-badge.blocked {
		background: rgba(153, 27, 27, 0.32);
		border: 1px solid rgba(248, 113, 113, 0.5);
		color: #fee2e2;
	}

	.mp-eligibility-badge.blocked i {
		color: #f87171;
		font-size: 1.05rem;
		margin-top: 0.1rem;
	}

	.mp-eligibility-text {
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
	}

	.mp-eligibility-text small {
		opacity: 0.9;
		font-size: 0.77rem;
	}

	.mp-fields-box {
		background: rgb(32, 32, 32);
		border: 1px solid rgba(255, 255, 255, 0.12);
		border-radius: 8px;
		padding: 0.65rem 0.8rem;
		display: flex;
		flex-direction: column;
		gap: 0.55rem;
	}

	.mp-fields-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.mp-quick-copy-row {
		display: flex;
		gap: 0.4rem;
		flex-wrap: wrap;
	}

	.mp-chips-grid {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
	}

	.mp-chip {
		background: rgb(56, 56, 56);
		border: 1px solid rgba(255, 255, 255, 0.1);
		border-radius: 6px;
		padding: 0.25rem 0.55rem;
		font-size: 0.77rem;
		color: #e2e8f0;
	}

	.mp-chip strong {
		color: #94a3b8;
		font-weight: 500;
	}

	.mp-photos-section {
		display: flex;
		flex-direction: column;
		gap: 0.55rem;
	}

	.mp-photo-tools {
		display: flex;
		gap: 0.35rem;
	}

	.mp-photos-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(92px, 1fr));
		gap: 0.5rem;
		max-height: 210px;
		overflow-y: auto;
		padding: 0.2rem;
	}

	.mp-photo-card {
		position: relative;
		border-radius: 8px;
		overflow: hidden;
		border: 2px solid rgba(255, 255, 255, 0.12);
		background: #18181b;
		transition: transform 0.2s ease, border-color 0.2s ease;
	}

	.mp-photo-card.selected {
		border-color: #2dd4bf;
	}

	.mp-photo-card:hover {
		transform: translateY(-2px);
	}

	.mp-photo-thumb-btn {
		display: block;
		width: 100%;
		height: 72px;
		padding: 0;
		border: none;
		background: transparent;
		cursor: pointer;
		position: relative;
	}

	.mp-photo-thumb-btn img {
		width: 100%;
		height: 100%;
		object-fit: cover;
		display: block;
		opacity: 0.55;
		transition: opacity 0.2s ease;
	}

	.mp-photo-card.selected .mp-photo-thumb-btn img {
		opacity: 1;
	}

	.mp-photo-check {
		position: absolute;
		top: 4px;
		left: 4px;
		background: rgba(0, 0, 0, 0.7);
		color: #2dd4bf;
		width: 20px;
		height: 20px;
		border-radius: 50%;
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 0.7rem;
	}

	.mp-photo-num {
		position: absolute;
		bottom: 3px;
		left: 4px;
		background: rgba(0, 0, 0, 0.72);
		color: #fff;
		font-size: 0.66rem;
		padding: 1px 4px;
		border-radius: 4px;
	}

	.mp-photo-open {
		position: absolute;
		top: 4px;
		right: 4px;
		background: rgba(0, 0, 0, 0.72);
		color: #e2e8f0;
		width: 20px;
		height: 20px;
		border-radius: 4px;
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 0.65rem;
		text-decoration: none;
	}

	.mp-photo-open:hover {
		background: #0284c7;
		color: #fff;
	}

	.btn-mp-download {
		width: 100%;
		background: rgb(56, 56, 56);
		border: 1px solid rgba(45, 212, 191, 0.4);
		border-radius: 8px;
		color: #5eead4;
		padding: 0.55rem 0.9rem;
		font-size: 0.85rem;
		font-weight: 600;
		cursor: pointer;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.5rem;
		transition: transform 0.2s ease, background 0.2s ease, box-shadow 0.2s ease;
	}

	.btn-mp-download:hover:not(:disabled) {
		background: rgb(76, 76, 76);
		transform: translateY(-2px);
		box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
	}

	.btn-mp-download:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.mp-no-photos {
		background: rgba(255, 255, 255, 0.05);
		border-radius: 8px;
		padding: 0.6rem 0.8rem;
		font-size: 0.8rem;
		color: #94a3b8;
	}

	.mp-cta-wrap {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		margin-top: 0.15rem;
	}

	.btn-mp-primary {
		width: 100%;
		border: none;
		border-radius: 10px;
		padding: 0.8rem 1rem;
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 0.85rem;
		text-align: left;
		color: #ffffff;
		background: linear-gradient(135deg, #1877f2, #0d9488);
		box-shadow: 0 4px 14px rgba(24, 119, 242, 0.35);
		transition: transform 0.2s ease, filter 0.2s ease, box-shadow 0.2s ease;
	}

	.btn-mp-primary:hover:not(:disabled) {
		transform: translateY(-2px);
		filter: brightness(1.07);
	}

	.btn-mp-primary:disabled {
		background: #3f3f46;
		box-shadow: none;
		opacity: 0.65;
		cursor: not-allowed;
	}

	.btn-mp-primary i {
		font-size: 1.5rem;
		min-width: 1.6rem;
		text-align: center;
	}

	.mp-fallback-link {
		font-size: 0.75rem;
		color: #38bdf8;
		text-decoration: none;
		align-self: flex-end;
	}

	.mp-fallback-link:hover {
		text-decoration: underline;
	}

	.btn-social-fb i,
	.btn-social-groups i,
	.btn-social-meta i {
		font-size: 1.5rem;
		min-width: 1.6rem;
		text-align: center;
	}

	.btn-social-text {
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
	}

	.btn-social-text strong {
		font-size: 0.92rem;
		font-weight: 700;
	}

	.btn-social-text small {
		font-size: 0.76rem;
		opacity: 0.9;
	}

	@keyframes popupScaleUp {
		from { transform: scale(0.95); opacity: 0; }
		to { transform: scale(1); opacity: 1; }
	}

	.popup-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		border-bottom: 1px solid rgba(255, 255, 255, 0.1);
		padding-bottom: 0.8rem;
	}

	.popup-title-group {
		display: flex;
		align-items: center;
		gap: 0.6rem;
	}

	.popup-wa-icon {
		font-size: 1.5rem;
		color: #25d366;
	}

	.popup-header h3 {
		margin: 0;
		font-size: 1.25rem;
		font-weight: 500;
		color: #ffffff;
	}

	.popup-close-btn {
		background: transparent;
		border: none;
		color: #aaa;
		font-size: 1.2rem;
		cursor: pointer;
		padding: 0.2rem 0.5rem;
		border-radius: 6px;
		transition: all 0.2s;
	}

	.popup-close-btn:hover {
		color: #fff;
		background: rgba(255, 255, 255, 0.1);
	}

	.popup-prop-badge {
		background: rgba(107, 33, 168, 0.2);
		border: 1px solid rgba(147, 51, 234, 0.3);
		border-radius: 8px;
		padding: 0.5rem 0.8rem;
		display: flex;
		align-items: center;
		gap: 0.6rem;
		font-size: 0.85rem;
	}

	.popup-prop-id {
		font-weight: 700;
		color: #c084fc;
		background: rgba(0, 0, 0, 0.3);
		padding: 0.15rem 0.45rem;
		border-radius: 4px;
	}

	.popup-prop-name {
		color: #e2e8f0;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.popup-body {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.popup-field {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}

	.popup-field label {
		font-size: 0.85rem;
		color: #ccc;
	}

	.input-with-icon {
		position: relative;
		display: flex;
		align-items: center;
	}

	.input-icon {
		position: absolute;
		left: 0.9rem;
		color: #888;
		font-size: 0.95rem;
		pointer-events: none;
	}

	.input-with-icon input {
		width: 100%;
		padding: 0.65rem 0.75rem 0.65rem 2.4rem;
		background: rgb(30, 30, 30);
		border: 1px solid rgba(255, 255, 255, 0.15);
		border-radius: 8px;
		color: #ffffff;
		font-size: 0.95rem;
		font-family: inherit;
		box-sizing: border-box;
		transition: border-color 0.2s, box-shadow 0.2s;
	}

	.input-with-icon input:focus {
		outline: none;
		border-color: #25d366;
		box-shadow: 0 0 0 2px rgba(37, 211, 102, 0.25);
	}

	.popup-link-box {
		background: rgb(30, 30, 30);
		border: 1px dashed rgba(255, 255, 255, 0.2);
		border-radius: 8px;
		padding: 0.65rem 0.8rem;
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}

	.link-label {
		font-size: 0.75rem;
		color: #888;
		text-transform: uppercase;
		letter-spacing: 0.5px;
	}

	.link-display {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
	}

	.link-display code {
		color: #38bdf8;
		font-size: 0.8rem;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		flex: 1;
	}

	.copy-btn {
		background: rgba(255, 255, 255, 0.08);
		border: 1px solid rgba(255, 255, 255, 0.15);
		border-radius: 6px;
		color: #fff;
		padding: 0.3rem 0.65rem;
		font-size: 0.8rem;
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 0.35rem;
		transition: all 0.2s;
		white-space: nowrap;
	}

	.copy-btn:hover {
		background: rgba(255, 255, 255, 0.15);
	}

	.copy-btn.copied {
		background: #166534;
		border-color: #22c55e;
		color: #86efac;
	}

	.popup-actions {
		display: flex;
		justify-content: flex-end;
		gap: 0.75rem;
		border-top: 1px solid rgba(255, 255, 255, 0.1);
		padding-top: 1rem;
		margin-top: 0.2rem;
	}

	.btn-cancel {
		background: transparent;
		border: 1px solid rgba(255, 255, 255, 0.2);
		border-radius: 8px;
		color: #ccc;
		padding: 0.6rem 1.1rem;
		font-size: 0.9rem;
		cursor: pointer;
		transition: all 0.2s;
	}

	.btn-cancel:hover {
		background: rgba(255, 255, 255, 0.08);
		color: #fff;
	}

	.btn-send-wa {
		background: #25d366;
		border: none;
		border-radius: 8px;
		color: #0b2912;
		font-weight: 600;
		padding: 0.6rem 1.2rem;
		font-size: 0.9rem;
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		transition: all 0.2s;
		box-shadow: 0 4px 12px rgba(37, 211, 102, 0.3);
	}

	.btn-send-wa:hover {
		background: #22c35e;
		transform: translateY(-2px);
		box-shadow: 0 6px 16px rgba(37, 211, 102, 0.4);
	}

	.mainContainer {
		display: flex;
		flex-direction: column;
		width: 100%;
		gap: 25px;
	}

	.prop__ima__info {
		display: flex;
		flex-direction: row;
		width: 100%;
		align-items: center;
		justify-content: center;
		padding: 10px;
		gap: 15px;
	}

	.prop__image {
		position: relative;
		display: flex;
		width: 50%;
		overflow: hidden;
	}

	.prop__image img {
		max-width: 100%;
		width: 100%;
		height: auto;
		object-fit: contain;
		display: block;
		border-radius: 8px;
	}

	.prop__clave {
		position: absolute;
		top: 13px;
		left: 15px;
		background: black;
		opacity: 50%;
		padding: 0 10px;
	}

	.prop__card {
		display: flex;
		flex-direction: column;
		justify-content: center;
		border: 1px solid white;
		width: 50%;
		height: auto;
		gap: 20px;
		padding: 15px;
		border-radius: 8px;
	}

	.select__conts {
		position: relative;
	}

	.select__conts.sent {
		opacity: 0.7;
		transform: scale(0.95);
		transition: all 0.3s ease;
	}

	.sent-indicator {
		position: absolute;
		top: 5px;
		right: 5px;
		background: rgba(76, 175, 80, 0.9);
		color: white;
		padding: 4px 8px;
		border-radius: 12px;
		font-size: 0.8rem;
		font-weight: bold;
		z-index: 25;
		box-shadow: 0 2px 4px rgba(0, 0, 0, 0.3);
	}

	.form__contCheck {
		position: absolute;
		top: 10px;
		left: 10px;
		z-index: 20;
	}

	img {
		width: 98%;
		height: auto;
		border-radius: 8px;
		object-fit: cover;
	}

	h1,
	h2 {
		margin: 0 auto;
		font-weight: 300;
	}

	.title {
		display: flex;
		width: 100%;
		justify-content: center;
		text-transform: capitalize;
		font-size: 0.5rem;
	}

	.prop__info {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		height: 85%;
	}

	.prop__card h1 {
		font-size: 1.5rem;
		font-weight: 100;
	}

	.prop__price {
		display: flex;
		justify-content: center;
		align-items: center;
		gap: 15px;
	}
	.prop__cont {
		display: flex;
		flex-direction: column;
		gap: 10px;
		justify-content: space-evenly;
	}

	.prop__features {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: center;
		gap: 20px;
	}

	.actions {
		display: flex;
		width: 100%;
		height: 10%;
		justify-content: space-around;
		align-items: center;
		gap: 1rem;
	}

	.actions .action-icon {
		--fa-display: inline-flex;
		display: inline-flex !important;
		align-items: center !important;
		justify-content: center !important;
		width: 36px;
		height: 36px;
		padding: 0 !important;
		margin: 0 !important;
		line-height: 1 !important;
		box-sizing: border-box !important;
	}

	.btn__options {
		display: flex;
		width: 100%;
		justify-content: space-evenly;
		flex-wrap: wrap;
	}

	.queued-indicator {
		position: absolute;
		top: 10px;
		right: 10px;
		background: rgba(245, 158, 11, 0.92);
		color: #111827;
		padding: 4px 9px;
		border-radius: 12px;
		font-size: 0.78rem;
		font-weight: 700;
		z-index: 25;
		box-shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
	}

	.waba-dispatch-panel {
		display: flex;
		flex-direction: column;
		gap: 0.55rem;
		width: min(860px, 96%);
		margin: 1rem auto;
		padding: 1rem 1.25rem;
		background: linear-gradient(135deg, rgba(16, 185, 129, 0.1), rgba(17, 24, 39, 0.75));
		border: 1px solid rgba(16, 185, 129, 0.35);
		border-radius: 12px;
	}

	.waba-dispatch-top {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 0.75rem;
	}

	.waba-dispatch-title {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 1rem;
		font-weight: 700;
		color: #ecfdf5;
	}

	.waba-dispatch-title i {
		color: #25d366;
		font-size: 1.2rem;
	}

	.waba-badges {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.waba-shield-badge {
		background: rgba(16, 185, 129, 0.2);
		color: #34d399;
		border: 1px solid rgba(16, 185, 129, 0.45);
		padding: 0.22rem 0.65rem;
		border-radius: 999px;
		font-size: 0.78rem;
		font-weight: 700;
	}

	.waba-excluded-badge {
		background: rgba(255, 255, 255, 0.08);
		color: #d1d5db;
		border: 1px solid rgba(255, 255, 255, 0.15);
		padding: 0.22rem 0.65rem;
		border-radius: 999px;
		font-size: 0.75rem;
	}

	.mode-selector {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.65rem;
		margin-top: 0.25rem;
		padding: 0.85rem 1rem;
		background: rgba(0, 0, 0, 0.28);
		border-radius: 10px;
		border: 1px solid rgba(255, 255, 255, 0.08);
	}

	.switch-container {
		display: flex;
		align-items: center;
		justify-content: center;
		flex-wrap: wrap;
		gap: 0.9rem;
	}

	.mode-label {
		font-size: 0.92rem;
		color: rgba(255, 255, 255, 0.55);
		transition: all 0.25s ease;
		font-weight: 500;
	}

	.mode-label.active {
		color: #38bdf8;
		font-weight: 700;
	}

	.mode-label.api.active {
		color: #34d399;
		font-weight: 700;
	}

	.switch {
		position: relative;
		display: inline-block;
		width: 56px;
		height: 30px;
	}

	.switch input {
		opacity: 0;
		width: 0;
		height: 0;
	}

	.slider {
		position: absolute;
		cursor: pointer;
		inset: 0;
		background-color: #0284c7;
		transition: 0.3s;
		border-radius: 30px;
		border: 2px solid rgba(255, 255, 255, 0.22);
	}

	.slider:before {
		position: absolute;
		content: '';
		height: 20px;
		width: 20px;
		left: 3px;
		bottom: 3px;
		background-color: white;
		transition: 0.3s;
		border-radius: 50%;
	}

	.switch input:checked + .slider {
		background-color: #10b981;
		border-color: #34d399;
	}

	.switch input:checked + .slider:before {
		transform: translateX(26px);
	}

	.mode-description {
		text-align: center;
		max-width: 680px;
	}

	.mode-description p {
		margin: 0;
		font-size: 0.84rem;
		color: rgba(255, 255, 255, 0.8);
		line-height: 1.45;
	}

	.mode-description code {
		background: rgba(0, 0, 0, 0.35);
		color: #6ee7b7;
		padding: 0.1rem 0.4rem;
		border-radius: 4px;
		font-size: 0.78rem;
	}

	.many-hint {
		margin: 0;
		font-size: 0.8rem;
		color: #fde68a;
		background: rgba(245, 158, 11, 0.12);
		border: 1px solid rgba(245, 158, 11, 0.3);
		padding: 0.4rem 0.75rem;
		border-radius: 8px;
		text-align: center;
	}

	.sect__Title {
		display: flex;
		flex-direction: column;
		justify-content: center;
		gap: 0.6rem;
	}

	.opti__cont {
		display: flex;
		justify-content: center;
		flex-wrap: wrap;
		gap: 30px;
	}

	.cards__container {
		display: flex;
		flex-direction: row;
		width: 100%;
		max-width: 1200px;
		padding: 10px;
		flex-wrap: wrap;
		align-items: center;
		justify-content: center;
		gap: 15px;
	}

	.btn__send {
		display: flex;
		align-items: center;
		justify-content: center;
		flex-wrap: wrap;
		gap: 2rem;
		padding: 1rem;
	}

	.send__Prop {
		background: rgb(56, 56, 56);
		border: 1px solid rgba(255, 255, 255, 0.1);
		border-radius: 8px;
		padding: 0.75rem 1.5rem;
		cursor: pointer;
		transition:
			transform 0.2s,
			box-shadow 0.2s;
		color: white;
		font-size: 1rem;
		font-weight: 600;
	}

	.send__Prop:hover:not(:disabled) {
		transform: translateY(-2px);
		box-shadow: 0 5px 15px rgba(0, 0, 0, 0.3);
		background: rgb(76, 76, 76);
	}

	.send__Prop:disabled {
		opacity: 0.55;
		cursor: not-allowed;
		background: rgb(40, 40, 40);
		border-color: rgba(255, 255, 255, 0.1);
	}

	.send__Prop.auto-mode:not(:disabled) {
		background: linear-gradient(135deg, #10b981, #059669);
		border-color: #10b981;
	}

	.send__Prop.auto-mode:hover:not(:disabled) {
		background: linear-gradient(135deg, #059669, #047857);
	}

	.send__Prop.manual-mode:not(:disabled) {
		background: linear-gradient(135deg, #0284c7, #0369a1);
		border-color: #38bdf8;
	}

	.send__Prop.manual-mode:hover:not(:disabled) {
		background: linear-gradient(135deg, #0369a1, #075985);
	}

	.btn__send label {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		cursor: pointer;
	}

	.btn__send input[type='checkbox'] {
		cursor: pointer;
	}

	.prop__captador_row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		margin: 0.35rem 0;
	}

	.badge-syn-tag {
		background: rgba(16, 185, 129, 0.2);
		color: #10b981;
		border: 1px solid rgba(16, 185, 129, 0.4);
		font-size: 0.8rem;
		font-weight: 600;
		padding: 0.2rem 0.55rem;
		border-radius: 4px;
	}

	.badge-phone-link {
		background: rgba(56, 189, 248, 0.15);
		color: #0284c7;
		border: 1px solid rgba(56, 189, 248, 0.35);
		font-size: 0.8rem;
		font-weight: 600;
		padding: 0.2rem 0.55rem;
		border-radius: 4px;
		text-decoration: none;
		font-family: monospace;
		transition: all 0.2s ease;
	}

	.badge-phone-link:hover {
		background: rgba(56, 189, 248, 0.25);
		color: #0369a1;
	}


	.badge-direct-tag {
		background: rgba(147, 51, 234, 0.15);
		color: #7e22ce;
		border: 1px solid rgba(147, 51, 234, 0.35);
		font-size: 0.8rem;
		font-weight: 600;
		padding: 0.2rem 0.55rem;
		border-radius: 4px;
	}

	.badge-comp-tag {
		background: rgba(245, 158, 11, 0.15);
		color: #d97706;
		border: 1px solid rgba(245, 158, 11, 0.35);
		font-size: 0.8rem;
		font-weight: 600;
		padding: 0.2rem 0.55rem;
		border-radius: 4px;
	}

	/* .card__container {  */
	/* display: flex;  */
	/* flex-direction: column;  */
	/* width: 350px; */
	/* justify-content: center;
      align-items: center;   */
	/* border: 1px solid grey; */
	/* border-radius: 5px; */
	/* } */

	@media (max-width: 800px) {
		.prop__ima__info {
			flex-direction: column;
			/* width: auto; */
		}
		.prop__image {
			/* display: flex; */
			/* width: 100%; */
			align-items: center;
			justify-content: center;
		}
		.prop__clave {
			top: 350px;
			left: 230px;
		}
		img {
			width: 100%;
		}
		.prop__card {
			width: 98%;
			height: auto;
			padding: 10px;
		}
	}

	@media (max-width: 400px) {
		.prop__image {
			width: 100%;
		}
		img {
			width: 95%;
		}
		.prop__card {
			font-size: 0.8rem;
		}
		.prop__clave {
			top: 15px;
			left: 15px;
		}
	}

	/* === ESTILOS DE PAUSA / CUARENTENA (#614) === */
	.pause-quarantine-banner {
		width: 100%;
		max-width: 980px;
		margin: 0.5rem auto 1rem auto;
		padding: 0.9rem 1.15rem;
		border-radius: 10px;
		background: linear-gradient(135deg, rgba(180, 83, 9, 0.25), rgba(217, 119, 6, 0.16));
		border: 1.5px solid rgba(245, 158, 11, 0.7);
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		flex-wrap: wrap;
		box-sizing: border-box;
	}

	.pause-banner-left {
		display: flex;
		align-items: flex-start;
		gap: 0.85rem;
		flex: 1 1 320px;
	}

	.pause-banner-icon {
		font-size: 1.5rem;
		line-height: 1;
		background: rgba(217, 119, 6, 0.95);
		color: #fffbeb;
		padding: 0.45rem 0.6rem;
		border-radius: 8px;
		flex-shrink: 0;
	}

	.pause-banner-info {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.pause-banner-title {
		font-weight: 700;
		font-size: 0.95rem;
		color: #fef3c7;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.pause-reason-pill {
		background: rgba(245, 158, 11, 0.25);
		border: 1px solid rgba(252, 211, 77, 0.6);
		color: #fde68a;
		padding: 0.15rem 0.55rem;
		border-radius: 999px;
		font-size: 0.78rem;
		font-weight: 600;
	}

	.pause-banner-note {
		margin: 0;
		font-size: 0.85rem;
		color: #fffbeb;
	}

	.pause-banner-meta {
		margin: 0;
		font-size: 0.78rem;
		color: #fcd34d;
	}

	.btn-reactivate-banner {
		display: inline-flex;
		align-items: center;
		gap: 0.45rem;
		padding: 0.55rem 1rem;
		border-radius: 8px;
		border: 1px solid #34d399;
		background: linear-gradient(135deg, #059669, #10b981);
		color: #ffffff;
		font-weight: 600;
		font-size: 0.88rem;
		cursor: pointer;
		transition: all 0.2s ease;
	}

	.btn-reactivate-banner:hover:not(:disabled) {
		transform: translateY(-1px);
		box-shadow: 0 4px 12px rgba(16, 185, 129, 0.35);
	}

	.prop__ima__info.is-paused-card {
		border: 1px solid rgba(245, 158, 11, 0.45);
		border-radius: 10px;
	}

	.detail-paused-badge {
		position: absolute;
		top: 12px;
		right: 12px;
		background: rgba(217, 119, 6, 0.95);
		color: #fffbeb;
		border: 1px solid rgba(253, 230, 138, 0.75);
		padding: 0.28rem 0.7rem;
		border-radius: 999px;
		font-size: 0.78rem;
		font-weight: 700;
		letter-spacing: 0.03em;
		z-index: 6;
		box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
	}

	.btn-quarantine-toggle {
		display: inline-flex;
		align-items: center;
		gap: 0.45rem;
		padding: 0.55rem 1rem;
		border-radius: 6px;
		font-weight: 600;
		font-size: 0.9rem;
		cursor: pointer;
		transition: all 0.2s ease;
		border: 1px solid transparent;
		color: #ffffff;
	}

	.btn-quarantine-toggle.pause {
		background: linear-gradient(135deg, #b45309, #d97706);
		border-color: rgba(251, 191, 36, 0.55);
	}

	.btn-quarantine-toggle.pause:hover:not(:disabled) {
		background: linear-gradient(135deg, #d97706, #f59e0b);
		transform: translateY(-1px);
	}

	.btn-quarantine-toggle.reactivate {
		background: linear-gradient(135deg, #047857, #10b981);
		border-color: rgba(52, 211, 153, 0.6);
	}

	.btn-quarantine-toggle.reactivate:hover:not(:disabled) {
		background: linear-gradient(135deg, #059669, #34d399);
		transform: translateY(-1px);
	}

	.pause-popup-card {
		max-width: 520px;
	}

	.popup-pause-icon {
		font-size: 1.35rem;
		color: #f59e0b;
	}

	.pause-impact-info {
		display: flex;
		align-items: flex-start;
		gap: 0.6rem;
		padding: 0.65rem 0.85rem;
		border-radius: 8px;
		background: rgba(245, 158, 11, 0.14);
		border: 1px solid rgba(245, 158, 11, 0.35);
		font-size: 0.82rem;
		line-height: 1.4;
		color: #fef3c7;
	}

	.pause-impact-info i {
		color: #f59e0b;
		margin-top: 0.15rem;
	}

	.pause-reasons-grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
		gap: 0.5rem;
	}

	.pause-reason-option {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.55rem 0.75rem;
		border-radius: 8px;
		background: rgb(30, 30, 30);
		border: 1px solid rgba(255, 255, 255, 0.15);
		color: #e5e7eb;
		font-size: 0.85rem;
		cursor: pointer;
		transition: all 0.15s ease;
	}

	.pause-reason-option:hover {
		border-color: rgba(245, 158, 11, 0.55);
	}

	.pause-reason-option.selected {
		background: rgba(217, 119, 6, 0.22);
		border-color: #f59e0b;
		color: #fef3c7;
		font-weight: 600;
	}

	.pause-reason-option input[type='radio'] {
		accent-color: #f59e0b;
		cursor: pointer;
	}

	.btn-confirm-pause {
		display: inline-flex;
		align-items: center;
		gap: 0.45rem;
		padding: 0.55rem 1.15rem;
		border-radius: 8px;
		border: 1px solid #f59e0b;
		background: linear-gradient(135deg, #b45309, #d97706);
		color: #fffbeb;
		font-weight: 600;
		font-size: 0.9rem;
		cursor: pointer;
		transition: all 0.2s ease;
	}

	.btn-confirm-pause:hover:not(:disabled) {
		background: linear-gradient(135deg, #d97706, #f59e0b);
	}

	.btn-confirm-pause:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}

	/* ===== ESTILOS BARRA ESTILO EASYBROKER + MENÚ ESTATUS + COMPARTIR (#637) ===== */
	.eb-page-top {
		display: flex;
		flex-direction: column;
		gap: 0.7rem;
		margin-bottom: 1rem;
	}

	.eb-toolbar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 0.65rem;
	}

	.eb-toolbar-left,
	.eb-toolbar-right {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.5rem;
	}

	.eb-status-wrapper {
		position: relative;
	}

	.eb-pill-btn {
		display: inline-flex;
		align-items: center;
		gap: 0.48rem;
		padding: 0.48rem 0.9rem;
		border-radius: 9px;
		border: 1px solid rgba(148, 163, 184, 0.35);
		background: rgba(255, 255, 255, 0.92);
		color: #0f172a;
		font-size: 0.86rem;
		font-weight: 600;
		cursor: pointer;
		transition: all 0.16s ease;
	}

	.eb-pill-btn:hover:not(:disabled) {
		border-color: rgba(99, 102, 241, 0.55);
		background: #ffffff;
		transform: translateY(-1px);
	}

	.eb-pill-btn:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}

	:global([data-theme="dark"]) .eb-pill-btn {
		background: rgba(30, 41, 59, 0.92);
		border-color: rgba(255, 255, 255, 0.16);
		color: #f1f5f9;
	}

	:global([data-theme="dark"]) .eb-pill-btn:hover:not(:disabled) {
		background: rgba(51, 65, 85, 0.95);
		border-color: rgba(129, 140, 248, 0.55);
	}

	.eb-pill-primary {
		background: #4f46e5;
		border-color: #4f46e5;
		color: #ffffff;
	}

	.eb-pill-primary:hover:not(:disabled) {
		background: #4338ca;
		border-color: #4338ca;
	}

	:global([data-theme="dark"]) .eb-pill-primary {
		background: #4f46e5;
		border-color: #6366f1;
		color: #ffffff;
	}

	:global([data-theme="dark"]) .eb-pill-primary:hover:not(:disabled) {
		background: #4338ca;
	}

	.eb-pill-muted {
		opacity: 0.55;
	}

	.eb-status-dot {
		width: 9px;
		height: 9px;
		border-radius: 50%;
		flex-shrink: 0;
		display: inline-block;
	}

	.eb-chevron {
		font-size: 0.7rem;
		opacity: 0.7;
		margin-left: 0.1rem;
	}

	.eb-status-dropdown {
		position: absolute;
		top: calc(100% + 6px);
		left: 0;
		width: 265px;
		background: #ffffff;
		border: 1px solid rgba(148, 163, 184, 0.35);
		border-radius: 12px;
		box-shadow: 0 14px 32px rgba(15, 23, 42, 0.22);
		padding: 0.6rem;
		z-index: 60;
		color: #0f172a;
	}

	:global([data-theme="dark"]) .eb-status-dropdown {
		background: #1e293b;
		border-color: rgba(255, 255, 255, 0.14);
		color: #f8fafc;
		box-shadow: 0 16px 36px rgba(0, 0, 0, 0.55);
	}

	.eb-dropdown-title {
		font-size: 0.78rem;
		font-weight: 700;
		opacity: 0.75;
		padding: 0.2rem 0.5rem 0.45rem;
	}

	.eb-status-list {
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.eb-status-item {
		display: flex;
		align-items: center;
		justify-content: space-between;
		width: 100%;
		padding: 0.48rem 0.55rem;
		border-radius: 8px;
		border: none;
		background: transparent;
		color: inherit;
		font-size: 0.85rem;
		font-weight: 500;
		cursor: pointer;
		text-align: left;
	}

	.eb-status-item:hover:not(:disabled) {
		background: rgba(99, 102, 241, 0.1);
	}

	.eb-status-item.selected {
		font-weight: 700;
		background: rgba(99, 102, 241, 0.12);
	}

	.eb-status-item-left {
		display: flex;
		align-items: center;
		gap: 0.55rem;
	}

	.eb-radio-ring {
		width: 16px;
		height: 16px;
		border-radius: 50%;
		border: 2px solid rgba(148, 163, 184, 0.6);
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
	}

	.eb-radio-ring.checked {
		border-color: #4f46e5;
		background: #4f46e5;
	}

	.eb-radio-core {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: #ffffff;
	}

	.eb-dropdown-note-box {
		margin-top: 0.45rem;
		padding-top: 0.45rem;
		border-top: 1px solid rgba(148, 163, 184, 0.22);
	}

	.eb-dropdown-note-input {
		width: 100%;
		box-sizing: border-box;
		padding: 0.42rem 0.55rem;
		border-radius: 7px;
		border: 1px solid rgba(148, 163, 184, 0.35);
		background: rgba(248, 250, 252, 0.9);
		color: inherit;
		font-size: 0.78rem;
	}

	:global([data-theme="dark"]) .eb-dropdown-note-input {
		background: rgba(15, 23, 42, 0.75);
		border-color: rgba(255, 255, 255, 0.15);
	}

	.eb-share-modal {
		max-width: 460px;
		gap: 0.9rem;
	}

	.eb-share-icon {
		font-size: 1.2rem;
		color: #818cf8;
	}

	.eb-share-tabs {
		display: flex;
		gap: 0.25rem;
		border-bottom: 1px solid rgba(148, 163, 184, 0.25);
	}

	.eb-share-tab {
		flex: 1 1 0;
		background: transparent;
		border: none;
		border-bottom: 2px solid transparent;
		padding: 0.55rem 0.65rem;
		color: rgba(255, 255, 255, 0.68);
		font-size: 0.88rem;
		font-weight: 600;
		cursor: pointer;
	}

	.eb-share-tab.active {
		color: #ffffff;
		border-bottom-color: #6366f1;
	}

	.eb-share-mode-hint {
		margin: 0;
		font-size: 0.79rem;
		color: rgba(226, 232, 240, 0.85);
	}

	.eb-share-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.55rem;
	}

	.eb-share-action-btn {
		display: flex;
		align-items: center;
		gap: 0.55rem;
		padding: 0.68rem 0.85rem;
		border-radius: 9px;
		border: 1px solid rgba(255, 255, 255, 0.16);
		background: rgba(30, 41, 59, 0.75);
		color: #f8fafc;
		font-size: 0.86rem;
		font-weight: 600;
		cursor: pointer;
		text-align: left;
		transition: all 0.15s ease;
	}

	.eb-share-action-btn:hover:not(:disabled) {
		border-color: rgba(129, 140, 248, 0.65);
		background: rgba(51, 65, 85, 0.9);
	}

	.eb-share-action-btn:disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}

	.eb-share-private-notice {
		padding: 0.55rem 0.75rem;
		border-radius: 8px;
		background: rgba(245, 158, 11, 0.16);
		border: 1px solid rgba(245, 158, 11, 0.42);
		color: #fef3c7;
		font-size: 0.78rem;
		line-height: 1.4;
	}

	.eb-ic-wa { color: #22c55e; }
	.eb-ic-fb { color: #3b82f6; }
	.eb-ic-mp { color: #f59e0b; }

	.eb-tag-warn {
		font-size: 0.72rem;
		color: #fbbf24;
		margin-left: 0.25rem;
	}

	@media (max-width: 640px) {
		.eb-share-grid {
			grid-template-columns: 1fr;
		}
	}

	.eb-colleague-banner {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		padding: 0.75rem 1rem;
		margin-bottom: 0.85rem;
		border-radius: 10px;
		background: rgba(2, 132, 199, 0.14);
		border: 1px solid rgba(56, 189, 248, 0.4);
		color: #e0f2fe;
	}

	.eb-colleague-title {
		font-size: 0.9rem;
		font-weight: 700;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		margin-bottom: 0.3rem;
	}

	.eb-colleague-meta {
		display: flex;
		flex-wrap: wrap;
		gap: 0.85rem;
		font-size: 0.8rem;
		color: #bae6fd;
	}

	.eb-ext-link {
		color: #38bdf8;
		text-decoration: underline;
	}

	.eb-l1-pill {
		background: #16a34a;
		color: #ffffff;
		font-size: 0.72rem;
		padding: 0.12rem 0.5rem;
		border-radius: 999px;
	}

	.eb-warn-pill {
		background: #ea580c;
		color: #ffffff;
		font-size: 0.72rem;
		padding: 0.12rem 0.5rem;
		border-radius: 999px;
	}

	.eb-colleague-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.45rem;
	}

	.eb-wa-btn {
		background: rgba(22, 163, 74, 0.25) !important;
		border-color: rgba(34, 197, 94, 0.55) !important;
		color: #86efac !important;
	}

	.eb-wa2-btn {
		background: rgba(234, 88, 12, 0.25) !important;
		border-color: rgba(251, 146, 60, 0.55) !important;
		color: #fed7aa !important;
	}

	.eb-l1-btn {
		background: rgba(2, 132, 199, 0.32) !important;
		border-color: rgba(56, 189, 248, 0.6) !important;
		color: #e0f2fe !important;
	}

	.eb-ret-btn {
		background: rgba(217, 119, 6, 0.28) !important;
		border-color: rgba(251, 191, 36, 0.55) !important;
		color: #fde68a !important;
	}

	.feature-pay-trigger {
		background: transparent;
		border: none;
		padding: 2px 6px;
		border-radius: 999px;
		color: inherit;
		opacity: 0.58;
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
		font-size: inherit;
		font-family: inherit;
		cursor: pointer;
		transition: opacity 0.15s ease, color 0.15s ease, background 0.15s ease;
	}

	.feature-pay-trigger:hover {
		opacity: 1;
		background: rgba(148, 163, 184, 0.14);
	}

	.feature-pay-trigger.restricted,
	.feature-pay-badge {
		opacity: 1;
		color: #fde68a;
		font-weight: 700;
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
	}

	.prop-payment-popover {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: center;
		gap: 0.42rem;
		margin-top: 0.55rem;
		padding: 0.55rem 0.7rem;
		border-radius: 10px;
		background: rgba(15, 23, 42, 0.85);
		border: 1px solid rgba(148, 163, 184, 0.32);
	}

	.prop-payment-label {
		font-size: 0.76rem;
		font-weight: 600;
		color: #cbd5e1;
		margin-right: 0.15rem;
	}

	.pay-chip {
		padding: 0.24rem 0.62rem;
		border-radius: 999px;
		border: 1px solid rgba(148, 163, 184, 0.38);
		background: rgba(30, 41, 59, 0.6);
		color: #cbd5e1;
		font-size: 0.73rem;
		font-weight: 600;
		cursor: pointer;
	}

	.pay-chip:hover:not(:disabled) {
		border-color: rgba(56, 189, 248, 0.65);
		color: #f8fafc;
	}

	.pay-chip.active {
		background: rgba(14, 116, 144, 0.48);
		border-color: rgba(56, 189, 248, 0.85);
		color: #e0f2fe;
	}

	.pay-chip.active-cash {
		background: #d97706;
		border-color: #fde68a;
		color: #fffbeb;
	}

	.pay-chip-clear {
		border-style: dashed;
		color: #94a3b8;
	}

	.pay-popover-close {
		background: transparent;
		border: none;
		color: #94a3b8;
		font-size: 0.82rem;
		line-height: 1;
		padding: 0.2rem 0.35rem;
		cursor: pointer;
	}

	.pay-popover-close:hover {
		color: #f8fafc;
	}

	.pay-mode-note {
		font-size: 0.73rem;
		color: #94a3b8;
		margin-left: 0.2rem;
	}
</style>
