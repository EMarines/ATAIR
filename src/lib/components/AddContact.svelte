<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import { slide } from 'svelte/transition';
	import { goto } from '$app/navigation';
	import {
		systStatus,
		propertiesStore,
		property as propertyStore,
		contactsStore
	} from '$lib/stores/dataStore';
	import Search from './Search.svelte';
	import Tags from './Tags.svelte';
	import Ubication from './Ubication.svelte';
	import InputText from './InputText.svelte';
	import InputOptions from './InputOptions.svelte';
	import InputEmail from './InputEmail.svelte';
	import InputNumber from './InputNumber.svelte';
	import CardProperty from './CardProperty.svelte';
	import Button from './Button.svelte';
	import {
		typeContacts,
		operationalContactRoles,
		modeContact,
		typeProperties,
		modePays,
		oneToFive,
		oneToFour,
		oneToThree,
		contStage,
		arrendatarioStages,
		range
	} from '$lib/parameters';
	import type { Property, Contact, AddContactEvents, Todo } from '$lib/types';
	import { firebase } from '$lib/stores/firebaseStores';
	import { ranPrice } from '$lib/functions/rangeValue';
	import { convertOperationEbFb } from '$lib/functions/converterEb-Fb';
	import { getProposalUrl, ensureContactInProposalUrl } from '$lib/functions/urlUtils';
	import { normalizePhoneDigits } from '$lib/functions/format';
	import {
		normalizeStage,
		toCanonicalStageLabel,
		CANONICAL_STAGE_LABELS,
		isOtherContactType,
		isInvestorContactType
	} from '$lib/functions/contactBadge';
	import { buildSingleCopilotoCandidate, getChihuahuaDateKey } from '$lib/functions/copilotoPlanner';
	import {
		buildFallbackCopilotoCard,
		summarizeContactBinnacles,
		type CopilotoAnalyzedCard
	} from '$lib/functions/copilotoAnalyzer';
	import { onMount, onDestroy } from 'svelte';
	import { get } from 'svelte/store';
	import { db } from '$lib/firebase_toggle';
	import { collection, query, where, getDocs, doc, updateDoc } from 'firebase/firestore';

	const dispatch = createEventDispatcher<AddContactEvents>();

	// Validaciones
	const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

	interface ErroresFormulario {
		name?: string;
		lastname?: string;
		email?: string;
		telephon?: string;
		general?: string;
	}

	let erroresFormulario: ErroresFormulario = {};
	// Crear un tipo para los campos que queremos validar
	type CamposValidados = Pick<Contact, 'name' | 'lastname' | 'email' | 'telephon'>;
	let camposModificados: Record<keyof CamposValidados, boolean> = {
		name: false,
		lastname: false,
		email: false,
		telephon: false
	};
	let isDirty = false;
	let isSubmitting = false;
	let showProp = false;
	let searchTerm = '';
	let propToRender = $propertiesStore;
	let showAdditionalFields = false;
	let errorMessage = ''; // Variable para almacenar mensajes de error
	let showFooter = true; // Variable para controlar la visibilidad del footer
	let selectedProperties: string[] = [];

	// Variables para notificación automática (solo errores)
	let showNotification = false;
	let notificationMessage = '';
	let notificationType: 'error' = 'error';

	// Función para mostrar notificación de error
	function showAutoNotification(message: string, type: 'error' = 'error') {
		notificationMessage = message;
		notificationType = type;
		showNotification = true;

		// Asegurar que la animación se ejecute después de que el DOM se actualice
		setTimeout(() => {
			const notification = document.querySelector('.auto-notification');
			if (notification) {
				notification.classList.add('show');
			}
		}, 50);

		setTimeout(() => {
			showNotification = false;
		}, 1500);
	} // Variables para n8n webhook configuration
	// Auto-detección de entorno (Sandbox dev vs Producción)
	const isLocalhost =
		typeof window !== 'undefined' &&
		(window.location.hostname === 'localhost' ||
			window.location.hostname === '127.0.0.1' ||
			window.location.hostname.includes('localhost'));
	const isSandbox = import.meta.env.VITE_FIREBASE_ENV === 'dev' || isLocalhost;
	const environment = isSandbox ? 'TEST' : 'PRODUCTION';
	const useTestMode = isSandbox; // true para Sandbox / dev (test), false para producción

	const webhookUrlBase =
		import.meta.env.VITE_N8N_WEBHOOK_BASE ||
		'https://n8n-atair.duckdns.org/webhook/12c11a13-4b9f-416e-99c7-7e9cb5806fd5';
	const webhookUrlTest = webhookUrlBase + '?test=true';
	const webhookUrlProd = webhookUrlBase;

	// Estado unificado del formulario
	export let existingContact: Contact | null = null;

	// Función para enviar datos del contacto a n8n para sincronización con Google Contacts
	async function sendToN8n(contactData: Contact, propData: Property | null = null) {
		const startTime = Date.now();
		const webhookUrl = webhookUrlProd;

		try {
			// Preparar el paquete de datos para n8n (siguiendo el patrón exitoso de propiedades)
			const dataPackage = {
				isSandbox: isSandbox,
				contact: {
					id: contactData.id,
					name: contactData.name,
					lastname: contactData.lastname || '',
					fullName: `${contactData.name} ${contactData.lastname || ''}`.trim(),
					email: contactData.email || '',
					phone: contactData.telephon || '',
					notes: contactData.notes || '',
					company: (contactData as any).company || (contactData as any).inmobiliaria || '',
					inmobiliaria: (contactData as any).inmobiliaria || (contactData as any).company || '',
					procedencia: contactData.procedencia || '',
					typeContact: contactData.typeContact || '',
					contactMode: contactData.selecMC || '',
					budget: contactData.budget || 0,
					propertyType: contactData.selecTP || '',
					contactStage: contactData.contactStage || '',
					propCont: contactData.propCont || ''
				},
				property: propData ? {
					id: propData.public_id || propData.id || '',
					clave: propData.clavePropiedad || propData.claveEB || propData.claveMH || propData.public_id || '',
					colonia: propData.colonia || (typeof propData.location === 'object' ? propData.location?.name : propData.location) || '',
					nombreContactoCaptador: propData.nombreContactoCaptador || propData.agent || propData.propietario || '',
					companiaCaptadora: propData.companiaCaptadora || propData.idCompaniaCaptadora || '',
					procedencia: propData.procedencia || '',
					sourceName: propData.sourceName || ''
				} : null,
				metadata: {
					timestamp: Date.now(),
					timestampISO: new Date().toISOString(),
					source: 'ATAIR_APP',
					action: 'CREATE_CONTACT',
					requestedBy: 'AddContact_Component',
					testMode: isSandbox,
					skipGoogleTask: isSynergyOrAgentContact(contactData),
					version: '1.0',
					environment: environment
				},
				// Información adicional para Google Contacts
				googleContactsData: {
					displayName: contactData.name,
					givenName: contactData.name.split(' ')[0] || contactData.name,
					familyName: contactData.lastname || contactData.name.split(' ').slice(1).join(' ') || '',
					phoneNumbers: [
						{
							value: contactData.telephon,
							type: 'mobile'
						}
					],
					emailAddresses: contactData.email
						? [
								{
									value: contactData.email,
									type: 'home'
								}
							]
						: [],
					organizations: [
						{
							name: 'ATAIR Contact',
							title: contactData.typeContact || 'Comprador'
						}
					]
				}
			};

			console.log('📦 PAQUETE COMPLETO A ENVIAR A N8N:', JSON.stringify(dataPackage, null, 2));

			const jsonString = JSON.stringify(dataPackage);
			const bodyToSend = jsonString;

			console.log('🔗 Sincronizando con Google Contacts vía /api/contacts/google-sync...');

			// Crear AbortController para timeout (30s para dar margen a la API de Google Contacts)
			const controller = new AbortController();
			const timeoutMs = 30000;
			const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

			try {
				let response;

				// Intentar primero a través de la ruta interna de SvelteKit /api/contacts/google-sync para evitar CORS
				try {
					response = await fetch('/api/contacts/google-sync', {
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							Accept: 'application/json'
						},
						body: bodyToSend,
						signal: controller.signal,
						keepalive: true
					});
					console.log('✅ Conexión con /api/contacts/google-sync completada');
				} catch (apiError) {
					console.warn('⚠️ Fallback a webhook directo n8n:', apiError);
					response = await fetch(webhookUrl, {
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							Accept: 'application/json'
						},
						body: bodyToSend,
						signal: controller.signal,
						keepalive: true
					});
				}

				clearTimeout(timeoutId);

				const duration = Date.now() - startTime;
				console.log(`⏱️ Tiempo de respuesta: ${duration}ms`);
				console.log('📡 Respuesta - Status:', response.status);
				console.log('📡 Respuesta de n8n - StatusText:', response.statusText);
				console.log(
					'📡 Respuesta de n8n - Headers:',
					Object.fromEntries(response.headers.entries())
				);
				console.log('🔍 URL utilizada:', webhookUrl);
				console.log(`🔧 Modo: ${useTestMode ? 'TEST' : 'PRODUCCIÓN'}`);

				// En modo no-cors, status 0 es normal y significa que la petición se envió
				if (response.status === 0) {
					console.log('✅ MODO NO-CORS: Petición enviada exitosamente (status 0 es normal)');

					return; // Salir exitosamente
				}

				if (response.ok) {
					let result;
					try {
						const responseText = await response.text();
						console.log('📄 Respuesta cruda:', responseText);

						if (responseText) {
							result = JSON.parse(responseText);
						} else {
							result = { message: 'Success - No response body' };
						}
					} catch (parseError) {
						console.log('⚠️ No se pudo parsear JSON, pero la respuesta fue exitosa');
						result = { message: 'Success - Response not JSON' };
					}

					console.log('✅ ÉXITO: Contacto enviado a n8n:', result);

					// 🔥 Capturar googleContactId, googleTaskId y notas/frase generadas
					const gId = result?.googleContactId || result?.resourceName || null;
					const gTaskId = result?.googleTaskId || result?.id || null;
					const generatedPhrase = result?.phrase || '';
					const generatedNotes = result?.notes || generatedPhrase;

					if (gTaskId) {
						console.log('📋 Google Task ID recibido:', gTaskId);
					}

					if (gId || generatedNotes) {
						console.log('🆔 Google Contact ID recibido:', gId);
						console.log('📝 Frase/Notas generadas recibidas:', generatedNotes);

						// Actualizar el contacto en Firebase con el googleContactId y la frase/notas generadas
						try {
							const existingNotes = contactData.notes ? contactData.notes.trim() : '';
							let updatedNotes = existingNotes;
							if (generatedNotes) {
								if (!existingNotes) {
									updatedNotes = generatedNotes;
								} else if (!existingNotes.includes(generatedPhrase)) {
									updatedNotes = `${generatedNotes}\n${existingNotes}`;
								}
							}

							const updatedContactData = {
								...contactData,
								...(gId ? { googleContactId: gId, googleSyncedAt: Date.now() } : {}),
								notes: updatedNotes
							};

							console.log('💾 Actualizando contacto con Google ID y notas generadas...');
							const updateResult = await contactsStore.update(updatedContactData);

							if (updateResult.success) {
								console.log('✅ Google Contact ID y Notas guardados en Firebase');
								return {
									success: true,
									googleContactId: gId,
									googleTaskId: gTaskId,
									notes: updatedNotes,
									phrase: generatedPhrase
								};
							} else {
								console.error('❌ Error guardando Google Contact ID y Notas:', updateResult.error);
							}
						} catch (updateError) {
							console.error('❌ Error actualizando contacto con Google ID y notas:', updateError);
						}
					} else {
						console.log('⚠️ No se recibió googleContactId ni notas en la respuesta');
					}

					return {
						...result,
						googleTaskId: gTaskId
					};
				} else {
					// Intentar obtener el cuerpo de la respuesta de error
					let errorBody = '';
					try {
						errorBody = await response.text();
					} catch (e) {
						errorBody = 'No se pudo leer el cuerpo del error';
					}

					throw new Error(`HTTP ${response.status}: ${response.statusText}\nDetalle: ${errorBody}`);
				}
			} catch (fetchError) {
				clearTimeout(timeoutId);

				if (fetchError.name === 'AbortError') {
					throw new Error('Timeout: El servidor n8n no respondió en 30 segundos');
				}
				throw fetchError;
			}
		} catch (error) {
			const duration = Date.now() - startTime;
			console.error('❌ ERROR COMPLETO al enviar a n8n:', error);
			console.error('❌ Duración hasta el error:', duration + 'ms');

			// Mostrar alerta de error detallada
			let errorMessage = '';
			if (error.message.includes('Failed to fetch')) {
				errorMessage =
					`🌐 Error de conectividad con n8n:\n\n` +
					`• El webhook funciona desde terminal, pero el navegador lo bloquea\n` +
					`• Esto es típico por políticas CORS del navegador\n` +
					`• El contacto se guardó en Firebase correctamente\n` +
					`• Tiempo transcurrido: ${duration}ms\n\n` +
					`💡 SOLUCIONES:\n` +
					`1. Verificar configuración CORS en n8n\n` +
					`2. Usar modo "Listen for test event" para desarrollo\n` +
					`3. Configurar un proxy para producción\n\n` +
					`URL: ${webhookUrl}`;
			} else if (error.message.includes('Timeout')) {
				errorMessage =
					`⏱️ Timeout al conectar con n8n:\n\n` +
					`El servidor tardó más de 30 segundos en responder.\n` +
					`Verifica el estado de tu servidor n8n.`;
			} else if (error.message.includes('NetworkError') || error.message.includes('CORS')) {
				errorMessage =
					`🚫 Error CORS detectado:\n\n` +
					`El navegador está bloqueando la petición por políticas de seguridad.\n` +
					`El webhook funciona (confirmado por terminal).\n` +
					`El contacto se guardó correctamente en Firebase.\n\n` +
					`💡 Para solucionar:\n` +
					`• Configura CORS en tu servidor n8n\n` +
					`• Usa "Listen for test event" para desarrollo`;
			} else {
				errorMessage =
					`❌ Error: ${error.message}\n\n` +
					`Tiempo: ${duration}ms\n` +
					`El contacto se guardó en Firebase correctamente.\n\n` +
					`💡 El webhook funciona desde terminal, pero hay un problema de conectividad desde el navegador.`;
			}

			// Mostrar notificación de error simplificada
			showAutoNotification(
				'⚠️ Contacto guardado en Firebase. Error de conexión con Google Contacts.',
				'error'
			);
		}
	}

	// 🔄 FUNCIÓN PARA ACTUALIZAR CONTACTO EN GOOGLE CONTACTS
	async function updateContactInGoogle(contactData: Contact) {
		if (!contactData.googleContactId) {
			console.log('⚠️ Contacto sin googleContactId previo, enviando como creación a Google Contacts...');
			const currentProp = get(propertyStore);
			return await sendToN8n(contactData, currentProp);
		}

		console.log('🔄 INICIANDO ACTUALIZACIÓN EN GOOGLE CONTACTS');
		console.log('🆔 Google Contact ID:', contactData.googleContactId);

		const startTime = Date.now();
		const currentProp = get(propertyStore);

		const dataPackage = {
			action: 'UPDATE',
			googleContactId: contactData.googleContactId,
			contact: {
				id: contactData.id,
				name: contactData.name,
				lastname: contactData.lastname || '',
				fullName: `${contactData.name} ${contactData.lastname || ''}`.trim(),
				email: contactData.email || '',
				phone: contactData.telephon || '',
				notes: contactData.notes || '',
				typeContact: contactData.typeContact || '',
				contactMode: contactData.selecMC || '',
				budget: contactData.budget || 0,
				propertyType: contactData.selecTP || '',
				contactStage: contactData.contactStage || ''
			},
			property: currentProp ? {
				id: currentProp.public_id || currentProp.id || '',
				clave: currentProp.clavePropiedad || currentProp.claveEB || currentProp.claveMH || currentProp.public_id || '',
				colonia: currentProp.colonia || (typeof currentProp.location === 'object' ? currentProp.location?.name : currentProp.location) || '',
				nombreContactoCaptador: currentProp.nombreContactoCaptador || currentProp.agent || currentProp.propietario || '',
				companiaCaptadora: currentProp.companiaCaptadora || currentProp.idCompaniaCaptadora || '',
				procedencia: currentProp.procedencia || '',
				sourceName: currentProp.sourceName || ''
			} : null,
			googleContactsData: {
				displayName: contactData.name,
				givenName: contactData.name.split(' ')[0] || contactData.name,
				familyName: contactData.lastname || contactData.name.split(' ').slice(1).join(' ') || '',
				phoneNumbers: [
					{
						value: contactData.telephon,
						type: 'mobile'
					}
				],
				emailAddresses: contactData.email
					? [
							{
								value: contactData.email,
								type: 'home'
							}
						]
					: [],
				organizations: [
					{
						name: 'ATAIR Contact',
						title: contactData.typeContact || 'Comprador'
					}
				]
			},
			metadata: {
				timestamp: Date.now(),
				timestampISO: new Date().toISOString(),
				source: 'ATAIR_APP',
				action: 'UPDATE_CONTACT',
				requestedBy: 'AddContact_Component',
				testMode: isSandbox,
				version: '1.0',
				environment: environment
			}
		};

		try {
			const controller = new AbortController();
			const timeoutMs = 30000;
			const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

			console.log('📦 PAQUETE UPDATE A ENVIAR A N8N:', JSON.stringify(dataPackage, null, 2));

			let response;
			try {
				response = await fetch('/api/contacts/google-sync', {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						Accept: 'application/json'
					},
					body: JSON.stringify(dataPackage),
					signal: controller.signal,
					keepalive: true
				});
				console.log('✅ Conexión UPDATE con /api/contacts/google-sync completada');
			} catch (apiError) {
				console.warn('⚠️ Fallback UPDATE a webhook directo n8n:', apiError);
				response = await fetch(webhookUrlProd, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						Accept: 'application/json'
					},
					body: JSON.stringify(dataPackage),
					signal: controller.signal,
					keepalive: true
				});
			}

			clearTimeout(timeoutId);
			const duration = Date.now() - startTime;

			if (response.ok) {
				const result = await response.json();
				console.log(`✅ UPDATE en Google Contacts exitoso en ${duration}ms:`, result);
				return { success: true, ...result, duration };
			} else {
				const errorText = await response.text();
				console.error('❌ Error response en UPDATE Google:', response.status, errorText);
				return { success: false, error: errorText, duration };
			}
		} catch (error) {
			const duration = Date.now() - startTime;
			console.error('❌ Error actualizando en Google:', error);
			return { success: false, error: (error as Error).message, duration };
		}
	}

	// 🗑️ FUNCIÓN PARA ELIMINAR CONTACTO DE GOOGLE CONTACTS
	async function deleteContactFromGoogle(contactData: Contact) {
		if (isSandbox) {
			console.log('🧪 [Sandbox] Eliminación Google Contacts en modo simulación');
			return { success: true, simulated: true };
		}

		if (!contactData.googleContactId) {
			console.log('⚠️ No se puede eliminar: contacto sin googleContactId');
			return { success: false, error: 'No Google Contact ID' };
		}

		console.log('🗑️ INICIANDO ELIMINACIÓN EN GOOGLE CONTACTS');
		console.log('🆔 Google Contact ID:', contactData.googleContactId);

		const startTime = Date.now();

		// Configurar URLs según el modo
		const webhookUrl = useTestMode ? webhookUrlTest : webhookUrlProd;

		const dataPackage = {
			action: 'DELETE',
			googleContactId: contactData.googleContactId,
			contact: {
				id: contactData.id,
				name: contactData.name,
				fullName: `${contactData.name} ${contactData.lastname || ''}`.trim()
			},
			metadata: {
				timestamp: Date.now(),
				timestampISO: new Date().toISOString(),
				source: 'ATAIR_APP',
				action: 'DELETE_CONTACT',
				requestedBy: 'AddContact_Component',
				testMode: useTestMode,
				version: '1.0',
				environment: environment
			}
		};

		try {
			const controller = new AbortController();
			const timeoutMs = 30000;
			const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

			console.log('📦 PAQUETE DELETE A ENVIAR A N8N:', JSON.stringify(dataPackage, null, 2));

			let response;
			try {
				response = await fetch('/api/contacts/google-sync', {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						Accept: 'application/json'
					},
					body: JSON.stringify(dataPackage),
					signal: controller.signal,
					keepalive: true
				});
			} catch (apiError) {
				response = await fetch(webhookUrlProd, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						Accept: 'application/json'
					},
					body: JSON.stringify(dataPackage),
					signal: controller.signal,
					keepalive: true
				});
			}

			clearTimeout(timeoutId);
			const duration = Date.now() - startTime;

			console.log(`✅ DELETE procesado en ${duration}ms`);
			return { success: true, duration };
		} catch (error) {
			const duration = Date.now() - startTime;
			console.error('❌ Error eliminando de Google:', error);
			return { success: false, error: (error as Error).message, duration };
		}
	}

	// 📅 CÁLCULO DEL SIGUIENTE DÍA HÁBIL (Saltando fines de semana al lunes)
	function getNextBusinessDayTimestamp(baseTimestamp?: number): number {
		const baseDate = baseTimestamp ? new Date(baseTimestamp) : new Date();
		const dayOfWeek = baseDate.getDay(); // 0: Dom, 1: Lun, 2: Mar, 3: Mié, 4: Jue, 5: Vie, 6: Sáb
		let daysToAdd = 1;
		if (dayOfWeek === 5) {
			// Viernes -> Lunes (+3 días)
			daysToAdd = 3;
		} else if (dayOfWeek === 6) {
			// Sábado -> Lunes (+2 días)
			daysToAdd = 2;
		} else if (dayOfWeek === 0) {
			// Domingo -> Lunes (+1 día)
			daysToAdd = 1;
		}
		const dueDate = new Date(baseDate);
		dueDate.setDate(dueDate.getDate() + daysToAdd);
		dueDate.setHours(10, 0, 0, 0); // Fijar a las 10:00 AM para el recordatorio
		return dueDate.getTime();
	}

	function isSynergyOrAgentContact(contactData?: Partial<Contact> | null): boolean {
		if (!contactData) return false;
		const t = String(contactData.typeContact || '').trim().toLowerCase();
		if (
			t.includes('agente') ||
			t.includes('constructor') ||
			t.includes('inmobiliaria') ||
			t.includes('colaborador') ||
			t.includes('asesor') ||
			t.includes('sinergia') ||
			isOtherContactType(t) ||
			isInvestorContactType(t)
		) {
			return true;
		}
		const normStage = normalizeStage(contactData.contactStage);
		if (normStage === 'NA' || normStage === 'INV') return true;
		const proc = String(contactData.procedencia || '').trim().toUpperCase();
		return proc === 'S1' || proc === 'S2' || proc === 'S3';
	}

	// 📅 CREAR TAREA AUTOMÁTICA CON ESTRATEGIA COPILOTO IA PARA EL DÍA SIGUIENTE HÁBIL
	async function createFollowUpTask(contactData: Contact, propData: Property | null, googleTaskId?: string) {
		if (isSynergyOrAgentContact(contactData)) {
			console.log('⏭️ [Alta Sinergia] Sin tarea automática; si se requiere, se crea manualmente.');
			return;
		}
		try {
			const nextBusinessDay = getNextBusinessDayTimestamp(contactData.createdAt);
			const fullName = `${contactData.name} ${contactData.lastname || ''}`.trim();
			const propInfo = propData
				? `${propData.clavePropiedad || propData.claveEB || propData.public_id || ''} ${propData.colonia ? '- ' + propData.colonia : ''}`.trim()
				: (contactData.propCont || '');

			const taskId = generateUUID();

			// Construir candidato Copiloto IA para compradores elegibles (E1, E2, E3, E4)
			const allProperties = get(propertiesStore) || [];
			const candidate = buildSingleCopilotoCandidate(contactData, allProperties, {
				baseUrl: 'https://matchhome.vercel.app',
				propHint: propInfo
			});

			if (candidate) {
				let card: CopilotoAnalyzedCard | null = null;
				try {
					const controller = new AbortController();
					const timeoutId = setTimeout(() => controller.abort(), 8000);
					const res = await fetch('/api/copiloto/analyze-batch', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ candidates: [candidate] }),
						signal: controller.signal
					});
					clearTimeout(timeoutId);
					if (res.ok) {
						const data = await res.json();
						if (data?.success && Array.isArray(data.results) && data.results[0]) {
							card = data.results[0] as CopilotoAnalyzedCard;
						}
					}
				} catch (aiErr) {
					console.warn('⚠️ [Alta Copiloto] Fallback determinístico por timeout/red:', aiErr);
				}

				if (!card) {
					const summary = summarizeContactBinnacles([], candidate);
					card = buildFallbackCopilotoCard(candidate, summary);
				}

				const scheduledRunDate = getChihuahuaDateKey(nextBusinessDay);
				const copilotoTodoData: Record<string, any> = {
					id: taskId,
					task: card.taskTitle,
					endTask: nextBusinessDay,
					timeTask: '10:00',
					timeString: '10:00',
					notes: card.objective,
					isCompleted: false,
					createdAt: Date.now(),
					contactId: contactData.id,
					type: 'ATAIR Copiloto',
					source: 'atair_copiloto',
					user: '',
					recurrence: 'NONE',
					completedAt: null,
					...(googleTaskId ? { googleTaskId } : {}),
					copilotoMeta: {
						contactId: card.contactId,
						fullName: card.fullName,
						telephon: card.telephon,
						stage: card.stage,
						priority: card.priority,
						isE1Over10Days: card.isE1Over10Days ?? false,
						...(card.e1Step ? { e1Step: card.e1Step } : {}),
						...(card.e2Step ? { e2Step: card.e2Step } : {}),
						missingProfileFields: card.missingProfileFields || [],
						askIfSellingProperty: card.askIfSellingProperty ?? false,
						isColdOver180Days: card.isColdOver180Days ?? false,
						...(card.coldStep ? { coldStep: card.coldStep } : {}),
						repliedToStep1: card.repliedToStep1 ?? false,
						daysSinceLastTouch: card.daysSinceLastTouch ?? 0,
						runDate: scheduledRunDate,
						action: card.action,
						objective: card.objective,
						why: card.why,
						recommendedExecution: card.recommendedExecution,
						whatsappDraft: card.whatsappDraft,
						suggestedStageChange: card.suggestedStageChange,
						propertyIds: card.propertyIds || [],
						propertyLinks: card.propertyLinks || [],
						e3FormUrl: card.e3FormUrl || '',
						callsWithoutReply: card.callsWithoutReply || 0,
						propertySendsWithoutReply: card.propertySendsWithoutReply || 0,
						proposedClose: false
					}
				};

				console.log('⚡ Creando tarjeta estratégica Copiloto IA al alta en Firestore:', copilotoTodoData);
				const taskResult = await firebase.addWithId('todos', taskId, copilotoTodoData);
				if (taskResult.success) {
					console.log('✅ Tarjeta Copiloto IA creada al alta (ID:', taskId, ')');
				} else {
					console.error('❌ Error guardando tarjeta Copiloto IA en Firestore:', taskResult.error);
				}
				return;
			}

			// Fallback para contactos no-compradores (Agentes, Propietarios, Arrendatarios o sin teléfono válido)
			const notesLines = [
				`Seguimiento inicial del contacto.`,
				`Teléfono: ${contactData.telephon || 'Sin teléfono'}`,
				propInfo ? `Propiedad de interés: ${propInfo}` : '',
				contactData.notes ? `Notas: ${contactData.notes}` : ''
			].filter(Boolean).join('\n');

			const todoData: any = {
				id: taskId,
				task: `Seguimiento: ${fullName}`,
				endTask: nextBusinessDay,
				timeTask: '10:00',
				notes: notesLines,
				isCompleted: false,
				createdAt: Date.now(),
				contactId: contactData.id,
				type: 'Seguimiento Etapa 1',
				source: 'google_tasks',
				...(googleTaskId ? { googleTaskId } : {})
			};

			console.log('📅 Creando tarea automática de Seguimiento en ATAIR/Firestore:', todoData);
			const taskResult = await firebase.addWithId('todos', taskId, todoData);
			if (taskResult.success) {
				console.log('✅ Tarea de seguimiento creada exitosamente en Firestore (ID:', taskId, ')');
			} else {
				console.error('❌ Error guardando tarea en Firestore:', taskResult.error);
			}
		} catch (taskErr) {
			console.error('⚠️ Excepción al crear tarea automática:', taskErr);
		}
	}

	// 🚀 AUTOMATIZACIÓN WHATSAPP (PHASE 1)
	async function triggerWhatsAppAutomation(contactData: Contact, propertyData: Property | null, isNew: boolean = false) {
		if (!contactData.telephon) return;

		if (isSandbox) {
			console.log('🧪 [Sandbox] Automatización WhatsApp en modo simulación (sin peticiones externas a Meta)');
			return;
		}

		console.log('🚀 Triggering WhatsApp Automation...');
		try {
			// Usamos endpoint relativo para que funcione en dev y prod
			const response = await fetch('/api/whatsapp/send', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					contact: { ...contactData, isNew },
					property: propertyData
				})
			});
			const result = await response.json();
			if (result.success) {
				console.log('✅ WhatsApp automated message sent!', result.data);
				showAutoNotification('WhatsApp enviado correctamente', 'error'); // Usamos el estilo existente aunque sea éxito
			} else {
				console.error('❌ WhatsApp automation failed:', result.error);
				// showAutoNotification('Error enviando WhatsApp', 'error');
			}
		} catch (e) {
			console.error('❌ WhatsApp fetch error:', e);
		}
	}

	// ⚡ FUNCIÓN DE SINCRONIZACIÓN EN SEGUNDO PLANO (NON-BLOCKING)
	async function runBackgroundSync(
		savedContact: Contact,
		propData: Property | null,
		isNew: boolean,
		isUpdated: boolean
	) {
		if (isNew) {
			console.log('🚀 [Background Sync] Sincronizando con n8n y Google Contacts & Tasks en segundo plano...');
			let returnedGoogleTaskId: string | undefined = undefined;

			try {
				const syncResult = await sendToN8n(savedContact, propData);
				if (syncResult && syncResult.notes) {
					savedContact.notes = syncResult.notes;
				}
				if (syncResult && syncResult.googleContactId) {
					savedContact.googleContactId = syncResult.googleContactId;
				}
				if (syncResult && (syncResult.googleTaskId || (syncResult as any).id)) {
					returnedGoogleTaskId = syncResult.googleTaskId || (syncResult as any).id;
					console.log('📋 Google Task ID recibido en background:', returnedGoogleTaskId);
				}
				// Refrescar store reactivo con las notas y Google IDs enriquecidos
				const currentContacts = get(contactsStore);
				const idx = currentContacts.findIndex((c) => c.id === savedContact.id);
				if (idx >= 0) {
					currentContacts[idx] = { ...savedContact };
					contactsStore.set([...currentContacts]);
				}
			} catch (n8nError) {
				console.error('⚠️ Error en sincronización n8n (segundo plano):', n8nError);
			}

			// 📅 Crear automáticamente la tarea de seguimiento Etapa 1 en ATAIR/Firestore (excepto Sinergias)
			if (!isSynergyOrAgentContact(savedContact)) {
				try {
					await createFollowUpTask(savedContact, propData, returnedGoogleTaskId);
				} catch (taskError) {
					console.error('⚠️ Error creando tarea automática de Seguimiento Etapa 1:', taskError);
				}
			} else {
				console.log('⏭️ [Alta Sinergia] Sin tarea automática; si se requiere, se crea manualmente.');
			}

			// WhatsApp automation si aplica
			try {
				await triggerWhatsAppAutomation(savedContact, propData, isNew);
			} catch (waError) {
				console.error('⚠️ Error triggering WhatsApp en segundo plano:', waError);
			}
		} else if (isUpdated && savedContact.googleContactId) {
			console.log('📝 [Background Sync] Actualizando contacto EXISTENTE en Google en segundo plano...');
			try {
				await updateContactInGoogle(savedContact);
			} catch (updateError) {
				console.error('⚠️ Error actualizando en Google en segundo plano:', updateError);
			}
		}

		// 🔗 Si el contacto tiene procedencia de Sinergia (S1, S2, S3, MH), sincronizar en cascada sus propiedades vinculadas
		if (savedContact.id && savedContact.procedencia && db) {
			try {
				const procCode = String(savedContact.procedencia).trim().toUpperCase();
				const procLabels: Record<string, string> = {
					MH: 'Match Home (MH)',
					EB: 'EasyBroker (EB)',
					S1: 'Sinergia 1 (S1)',
					S2: 'Sinergia 2 (S2)',
					S3: 'Sinergia 3 (S3)'
				};
				const procNombre = procLabels[procCode] || procCode;
				const [byContactId, byCaptadorId] = await Promise.all([
					getDocs(query(collection(db, 'properties'), where('contactId', '==', savedContact.id))),
					getDocs(query(collection(db, 'properties'), where('idContactoCaptador', '==', savedContact.id)))
				]);
				const docsToUpdate = new Map<string, any>();
				byContactId.forEach((d) => docsToUpdate.set(d.id, d));
				byCaptadorId.forEach((d) => docsToUpdate.set(d.id, d));

				for (const [propDocId, propSnap] of docsToUpdate.entries()) {
					const pData = propSnap.data();
					if (pData.procedencia !== procCode) {
						await updateDoc(doc(db, 'properties', propDocId), {
							procedencia: procCode,
							procedenciaNombre: procNombre
						});
						console.log(`✅ [Cascade Sinergia] Propiedad ${propDocId} actualizada a ${procCode}`);
					}
				}
			} catch (cascadeErr) {
				console.warn('⚠️ No se pudo sincronizar procedencia en cascada a propiedades:', cascadeErr);
			}
		}
	}

	function normalizeTypeContact(raw?: string): string {
		if (!raw) return '';
		const r = raw.trim();
		if (r === 'Cliente') return 'Comprador';
		if (r === 'Propietario') return 'Vendedor';
		if (r === 'Inmobiliaria' || r === 'Colaborador') return 'Agente Inmobiliario';
		if (r === 'Venta') return 'Comprador';
		if (r === 'Renta') return 'Arrendatario';
		if (r === 'Otros') return 'Otro';
		return r;
	}

	function isOwnerContactType(rawType?: string): boolean {
		const t = (rawType || '').toLowerCase();
		return (
			!t.includes('agente') &&
			!t.includes('constructor') &&
			(t.includes('vendedor') || t.includes('propietario') || t.includes('arrendador'))
		);
	}

	const normalizedInitialType = existingContact ? normalizeTypeContact(existingContact.typeContact) : '';

	let contact: Contact = existingContact
		? {
				...existingContact,
				telephon: normalizePhoneDigits(existingContact.telephon),
				company: (existingContact as any).company || (existingContact as any).inmobiliaria || '',
				inmobiliaria: (existingContact as any).inmobiliaria || (existingContact as any).company || '',
				operationalRole: (existingContact as any).operationalRole || '',
				procedencia: existingContact.procedencia || '',
				typeContact: normalizedInitialType,
				contactStage: isOwnerContactType(normalizedInitialType)
					? 'OW'
					: isOtherContactType(normalizedInitialType)
						? 'NA'
						: isInvestorContactType(normalizedInitialType)
							? 'INV'
							: toCanonicalStageLabel(existingContact)
		  }
		: {
				budget: 0, // Valor numérico por defecto
				company: '',
				inmobiliaria: '',
				operationalRole: '',
				procedencia: '',
				comContact: '',
				contactStage: CANONICAL_STAGE_LABELS[1],
				createdAt: Date.now(),
				email: '',
				halfBathroom: 0,
				id: '',
				lastname: '',
				locaProperty: [],
				modePay: '',
				name: '',
				notes: '',
				numBaths: 0,
				numBeds: 0,
				numParks: 0,
				propCont: '',
				rangeProp: '',
				selecMC: '',
				selecTP: '',
				tagsProperty: [],
				telephon: '',
				typeContact: '',
				publicUrl: ''
			};

	// Variable string para el input de presupuesto, inicializada desde el contact.budget actual (que ya considera existingContact)
	let budgetStringForInput: string = String(contact.budget);

	$: isOwnerType = isOwnerContactType(contact.typeContact);
	$: isOtherType = isOtherContactType(contact.typeContact);
	$: isInvestorType = isInvestorContactType(contact.typeContact);

	$: isAgentType = Boolean(
		contact.typeContact &&
		(contact.typeContact.toLowerCase().includes('agente') ||
		 contact.typeContact.toLowerCase().includes('constructor') ||
		 contact.typeContact.toLowerCase().includes('inmobiliaria') ||
		 contact.typeContact.toLowerCase().includes('colaborador') ||
		 contact.typeContact.toLowerCase().includes('asesor'))
	);

	onMount(() => {
		if (typeof window !== 'undefined') {
			const urlParams = new URLSearchParams(window.location.search);
			const paramName = urlParams.get('name') || urlParams.get('nombre');
			const paramType = urlParams.get('typeContact') || urlParams.get('type') || urlParams.get('tipo');
			const paramPhone = urlParams.get('phone') || urlParams.get('telefono');

			if (paramName && (!contact.name || contact.name === '')) {
				contact.name = paramName;
			}
			if (paramType && (!contact.typeContact || contact.typeContact === '')) {
				contact.typeContact = normalizeTypeContact(paramType);
			}
			if (paramPhone && (!contact.telephon || contact.telephon === '')) {
				contact.telephon = normalizePhoneDigits(paramPhone);
			}
			contact = { ...contact };
		}
	});

	// Función para generar un UUID
	function generateUUID() {
		return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
			const r = (Math.random() * 16) | 0;
			const v = c === 'x' ? r : (r & 0x3) | 0x8;
			return v.toString(16);
		});
	}

	function handleTelephonInput(event: CustomEvent<string | number | undefined>) {
		const normalized = normalizePhoneDigits(event?.detail ?? contact.telephon);
		if (contact.telephon !== normalized) {
			contact.telephon = normalized;
		}
		if (camposModificados.telephon) {
			validateField('telephon', normalized);
		}
	}

	function handleBlur(field: keyof CamposValidados) {
		if (field === 'telephon') {
			contact.telephon = normalizePhoneDigits(contact.telephon);
		}
		if (field in camposModificados) {
			camposModificados[field] = true;
			validateField(field, contact[field]);
		}
	}

	function validateField(field: keyof CamposValidados, value: any) {
		// Solo validar si el campo ha sido tocado o si el formulario está siendo enviado
		if (!camposModificados[field] && !isDirty) {
			return;
		}
		erroresFormulario[field] = '';
		switch (field) {
			case 'name':
				if (!value || !value.trim()) {
					erroresFormulario.name = 'El nombre es requerido';
				} else if (value.length < 2) {
					erroresFormulario.name = 'El nombre es muy corto';
				}
				break;
			case 'telephon': {
				const phoneDigits = normalizePhoneDigits(value);
				if (!phoneDigits) {
					erroresFormulario.telephon = 'El teléfono es requerido';
				} else if (phoneDigits.length < 10) {
					erroresFormulario.telephon = 'El teléfono debe tener al menos 10 dígitos';
				}
				break;
			}
			case 'email':
				if (!value || !value.trim()) {
					erroresFormulario.email = 'El email es requerido';
				} else if (!EMAIL_REGEX.test(value)) {
					erroresFormulario.email = 'Email inválido';
				}
				break;
			case 'lastname':
				if (!value || !value.trim()) {
					erroresFormulario.lastname = 'El apellido es requerido';
				} else if (value.length < 2) {
					erroresFormulario.lastname = 'El apellido es muy corto';
				}
				break;
		}
		console.log('Errores formulario:', erroresFormulario);
	}

	async function handleSubmit() {
		console.log(
			'[AddContact] handleSubmit: budgetStringForInput (valor del input) AL INICIO:',
			budgetStringForInput,
			'Tipo:',
			typeof budgetStringForInput
		);
		// El contact.budget original no se modifica directamente por el input bindeado a budgetStringForInput
		// console.log($propertyStore, contact, "handleSubmit");
		try {
			isSubmitting = true;

			const normalizedTelephon = normalizePhoneDigits(contact.telephon);
			contact.telephon = normalizedTelephon;

			// Validar que los campos requeridos estén presentes
			if (!contact.name || !normalizedTelephon) {
				errorMessage = 'Nombre y teléfono son campos obligatorios';
				showAutoNotification(errorMessage, 'error');
				return;
			}

			if (normalizedTelephon.length < 10) {
				camposModificados.telephon = true;
				erroresFormulario.telephon = 'El teléfono debe tener al menos 10 dígitos';
				errorMessage = 'El teléfono debe tener al menos 10 dígitos';
				showAutoNotification(errorMessage, 'error');
				return;
			}

			if (isAgentType) {
				const isConstructor = (contact.typeContact || '').toLowerCase().includes('constructor');
				if (!contact.company || !contact.company.trim()) {
					errorMessage = isConstructor
						? 'La Empresa / Constructora es obligatoria para un Constructor'
						: 'La Empresa / Inmobiliaria es obligatoria para un Agente Inmobiliario';
					showAutoNotification(errorMessage, 'error');
					return;
				}
				if (!contact.procedencia) {
					contact.procedencia = 'S1';
				}
			}

			// Parsear budgetStringForInput a número para guardar
			let parsedBudgetNumber: number = 0;
			if (
				budgetStringForInput !== null &&
				budgetStringForInput !== undefined &&
				String(budgetStringForInput).trim() !== ''
			) {
				let numericStringToParse = String(budgetStringForInput).trim();
				const lastComma = numericStringToParse.lastIndexOf(',');
				const lastDot = numericStringToParse.lastIndexOf('.');

				if (lastComma !== -1 && (lastDot === -1 || lastDot < lastComma)) {
					// Coma es decimal
					numericStringToParse = numericStringToParse.replace(/\./g, '').replace(',', '.');
				} else {
					// Punto es decimal o no hay decimal, comas son miles
					numericStringToParse = numericStringToParse.replace(/,/g, '');
				}
				// Eliminar cualquier caracter que no sea dígito o el primer punto decimal
				numericStringToParse = numericStringToParse.replace(
					/[^\d.]/g,
					(match, offset, fullString) => {
						return match === '.' && fullString.indexOf('.') === offset ? '.' : '';
					}
				);

				const tempParsedValue = parseFloat(numericStringToParse);
				parsedBudgetNumber = isNaN(tempParsedValue) ? 0 : tempParsedValue;
			}
			console.log(
				`[AddContact] handleSubmit: budgetStringForInput ('${budgetStringForInput}') parseado a parsedBudgetNumber:`,
				parsedBudgetNumber
			);

			const nowMs = Date.now();
			const resolvedStage = isOwnerType
				? 'OW'
				: isOtherType
					? 'NA'
					: isInvestorType
						? 'INV'
						: toCanonicalStageLabel(contact.contactStage || CANONICAL_STAGE_LABELS[1]);
			const normalizedResolvedStage = normalizeStage(resolvedStage);
			const isPausedStage = normalizedResolvedStage === 'PAU';
			const isInactiveStage = normalizedResolvedStage === 'IN';

			// Crear una copia limpia del contacto con valores por defecto para campos vacíos
			const cleanContactData: Contact = {
				id: contact.id || '',
				createdAt: contact.createdAt || nowMs,
				name: contact.name || '',
				lastname: contact.lastname || '',
				email: contact.email || '',
				telephon: normalizedTelephon,
				selecMC: contact.selecMC || 'Lona en Propiedad',
				comContact: contact.comContact || '',
				contactStage: resolvedStage,
				isActive: isPausedStage || isInactiveStage ? false : true,
				inactiveReason: isPausedStage
					? 'pausado'
					: isInactiveStage
						? ((contact.inactiveReason === 'ya_compro' ? 'ya_compro' : 'no_interesa'))
						: '',
				pausedAt: isPausedStage ? (contact.pausedAt || nowMs) : null,
				reactivateAt: isPausedStage ? (contact.reactivateAt || nowMs + 90 * 86_400_000) : null,
				budget: parsedBudgetNumber, // Usar el valor parseado
				selecTP: contact.selecTP || '',
				rangeProp: contact.rangeProp || '',
				numBaths: contact.numBaths || 0,
				numBeds: contact.numBeds || 0,
				numParks: contact.numParks || 0,
				halfBathroom: contact.halfBathroom || '',
				locaProperty: Array.isArray(contact.locaProperty) ? contact.locaProperty : [],
				tagsProperty: Array.isArray(contact.tagsProperty) ? contact.tagsProperty : [],
				modePay: contact.modePay || '',
				typeContact: contact.typeContact || '',
				// Propiedades opcionales - usar cadenas vacías para campos de texto
				color: contact.color || '',
				company: (contact as any).company || (contact as any).inmobiliaria || '',
				inmobiliaria: (contact as any).inmobiliaria || (contact as any).company || '',
				operationalRole: isOtherType ? (contact.operationalRole || '') : '',
				procedencia: contact.procedencia || '',
				contactType: contact.contactType || '',
				contMode: contact.contMode || '',
				notes: contact.notes || '',
				propCont: contact.propCont || '',
				publicUrl: contact.publicUrl
					? ensureContactInProposalUrl(contact.publicUrl, {
							...contact,
							id: existingContact ? (existingContact.id || contact.id) : '',
							isNew: !existingContact
					  }, normalizedTelephon)
					: (contact.propCont ? getProposalUrl(contact.propCont, {
							...contact,
							id: existingContact ? (existingContact.id || contact.id) : '',
							isNew: !existingContact
					  }, normalizedTelephon) : ''),
				// selecTO: contact.selecTO || '',
				// selecTO: convertOperationEbFb($propertyStore.selecTO) || '',

				sendedProperties: Array.isArray(contact.sendedProperties) ? contact.sendedProperties : [],
				title: contact.title || '',
				typeOperation: contact.typeOperation || '',
				typeProperty: contact.typeProperty || ''
			};
			// console.log(cleanContactData.typeContact)

			// Añadir propiedades opcionales de tipo number solo si tienen un valor
			if (contact.lastContact) {
				cleanContactData.lastContact = contact.lastContact;
			}

			if (contact.lastResponse) {
				cleanContactData.lastResponse = contact.lastResponse;
			}

			// Asegurarse de que el contacto tenga un ID válido
			if (!cleanContactData.id || cleanContactData.id.trim() === '') {
				// Generar un ID único si no existe
				cleanContactData.id = generateUUID();
				// console.log('Generando nuevo ID para el contacto:', cleanContactData.id);
			}

			// Validación final del ID
			if (!cleanContactData.id || cleanContactData.id.trim() === '') {
				console.error('Error crítico: Fallo al asignar ID al contacto', cleanContactData);
				throw new Error('Error crítico: Fallo al asignar ID al contacto');
			}

			// Añadir fecha de creación si no existe
			if (!cleanContactData.createdAt) {
				cleanContactData.createdAt = Date.now();
			}

			// console.log('Guardando contacto con ID:', cleanContactData.id);
			console.log(
				'[AddContact] handleSubmit: cleanContactData (DATOS FINALES A GUARDAR):',
				cleanContactData
			);
			console.log('🔥🔥🔥 ESTE LOG DEBE APARECER - SI NO LO VES HAY PROBLEMA DE CACHE 🔥🔥🔥');

			// Guardar el contacto en Firebase
			console.log('💾 Iniciando guardado en Firebase...');
			console.log('💾 existingContact:', existingContact);
			console.log('💾 Operación:', existingContact ? 'UPDATE' : 'ADD');

			let result;
			if (existingContact) {
				console.log('📝 Ejecutando contactsStore.update...');
				result = await contactsStore.update(cleanContactData);
			} else {
				console.log('➕ Ejecutando contactsStore.add...');
				result = await contactsStore.add(cleanContactData);
			}

			console.log('🎯 Resultado de Firebase:', result);

			if (!result.success) {
				const errorMessage = result.error
					? typeof result.error === 'string'
						? result.error
						: JSON.stringify(result.error)
					: 'Error al guardar el contacto';
				throw new Error(errorMessage);
			}

			// Asegurarse de que el contacto tenga el ID correcto después de guardarlo
			if (!existingContact && result.success && 'id' in result && result.id) {
				cleanContactData.id = result.id;
			}

			// Forzar una actualización manual del store para asegurar que el contacto aparezca en la lista
			if (!existingContact) {
				// Obtener la lista actual de contactos
				const currentContacts = get(contactsStore);

				// Verificar si el contacto ya existe en la lista
				const existingIndex = currentContacts.findIndex((c) => c.id === cleanContactData.id);

				if (existingIndex >= 0) {
					// Actualizar el contacto existente
					currentContacts[existingIndex] = { ...cleanContactData };
				} else {
					// Añadir el nuevo contacto a la lista
					currentContacts.push({ ...cleanContactData });
				}

				// Actualizar el store con la nueva lista
				contactsStore.set([...currentContacts]);

				console.log('📊 Store actualizado exitosamente');
				// console.log('Contacto añadido/actualizado manualmente en el store:', cleanContactData);
			}

			console.log('🚀 Punto de control: llegando al código de n8n...');

			// IMPORTANTE: Enviar a n8n ANTES del dispatch para evitar interrupciones
			console.log('🔍 Verificando si enviar a n8n...');
			console.log('🔍 existingContact:', existingContact);
			console.log('🔍 Es contacto nuevo?', !existingContact);

			// Determinar si es un contacto nuevo basándose en el resultado de Firebase
			const isNewContact = !existingContact && result.success && 'id' in result;
			const isUpdatedContact = existingContact && result.success;
			console.log('🔍 Es contacto REALMENTE nuevo (por Firebase)?', isNewContact);
			console.log('🔍 Es contacto ACTUALIZADO?', isUpdatedContact);

			// ⚡ Sincronización con Google Contacts & Tasks:
			// Esperamos la llamada a Google Sync con un timeout defensivo de 3.5s antes de la redirección
			// para garantizar que la conexión HTTP no sea cancelada al desmontar la vista.
			const currentProp = get(propertyStore);
			try {
				await Promise.race([
					runBackgroundSync({ ...cleanContactData }, currentProp, isNewContact, isUpdatedContact),
					new Promise((resolve) => setTimeout(resolve, 3500))
				]);
			} catch (syncErr) {
				console.error('⚠️ Error en runBackgroundSync:', syncErr);
			}

			// Emitir evento de éxito
			dispatch('success', { contact: cleanContactData });

			// Verificar nuevamente que el ID sea válido antes de redirigir
			if (cleanContactData.id && cleanContactData.id.trim() !== '') {
				// Establecer el estado del sistema para activar la sección de comentarios en la página de detalles
				$systStatus = 'addContact';

				// Redirigir de inmediato a la página de detalles del contacto
				goto(`/contact/${cleanContactData.id}`);
			} else {
				console.error('Error: ID inválido después de guardar', cleanContactData);
			}
		} catch (error) {
			console.error('Error en handleSubmit:', error);
			// Manejar el error de manera segura verificando su tipo
			let errorMsg = 'Desconocido';
			if (error instanceof Error) {
				errorMsg = error.message;
			} else if (typeof error === 'string') {
				errorMsg = error;
			} else if (error && typeof error === 'object') {
				errorMsg = JSON.stringify(error);
			}
			errorMessage = `Error: ${errorMsg}`;
		} finally {
			isSubmitting = false;
			// $systStatus = '';
			// contact.propCont = '';
			// contact.selecTP = '';
			// contact.rangeProp = '';
		}
	}

	function handlePropertySelection(property: string) {
		if (selectedProperties.includes(property)) {
			// Si la propiedad ya está seleccionada, la eliminamos
			selectedProperties = selectedProperties.filter((p) => p !== property);
		} else {
			// Si la propiedad no está seleccionada, la agregamos
			selectedProperties = [...selectedProperties, property];
		}
	}

	async function onCancel() {
		if (isDirty) {
			if (!confirm('¿Está seguro que desea cancelar? Se perderán los cambios no guardados.')) {
				return;
			}
		}
		$systStatus = '';
		propertyStore.set(null);
		dispatch('cancel');
	}

	// Agregar función para manejar clics fuera del componente
	function handleClickOutside(event: MouseEvent) {
		const searchContainer = document.querySelector('.search-container');
		if (searchContainer && !searchContainer.contains(event.target as Node)) {
			showProp = false;
		}
	}

	// Agregar y remover el event listener cuando el componente se monta/desmonta
	onMount(() => {
		document.addEventListener('click', handleClickOutside);
	});

	onDestroy(() => {
		document.removeEventListener('click', handleClickOutside);
	});

	// Modificar la función searProp
	function searProp(searchTerm: string) {
		if (searchTerm.length !== 0) {
			showProp = true;
			propToRender = $propertiesStore.filter((property) => {
				const searchInfo =
					`${property.location} ${property.title} ${property.public_id}`.toLowerCase();
				return searchInfo.includes(searchTerm.toLowerCase());
			});
		} else {
			showProp = false;
			propToRender = [];
		}
	}

	// // Agregar esta función
	// const autofocus = (node: HTMLElement) => {
	//     node.focus();
	// };

	// Función reactiva que no hace nada con el footer
	$: {
		if (showProp && propToRender.length > 0) {
			// No hacemos nada con el footer
		} else {
			// No hacemos nada con el footer
		}
	}
</script>

<div class="cont__alta">
	<h1 class="title">Alta de Contacto</h1>
	<form on:submit|preventDefault={handleSubmit} id="altaContactos" class="form-container">
		{#if erroresFormulario.general}
			<div class="error-message">
				{erroresFormulario.general}
			</div>
		{/if}

		<div class="features">
			<div class="fields-grid-2">
				<div class="input-group">
					<InputText
						identifier="name"
						name="Nombre *"
						bind:value={contact.name}
						on:blur={() => handleBlur('name')}
					/>
					{#if camposModificados.name && erroresFormulario.name}
						<span class="field-error">{erroresFormulario.name}</span>
					{/if}
				</div>

				<div class="input-group">
					<InputText
						identifier="lastname"
						name="Apellido"
						bind:value={contact.lastname}
						on:blur={() => handleBlur('lastname')}
					/>
					{#if camposModificados.lastname && erroresFormulario.lastname}
						<span class="field-error">{erroresFormulario.lastname}</span>
					{/if}
				</div>
			</div>

			<div class="fields-grid-2">
				<div class="input-group">
					<InputText
						identifier="telephon"
						name="Teléfono *"
						bind:value={contact.telephon}
						on:input={handleTelephonInput}
						on:blur={() => handleBlur('telephon')}
					/>
					{#if camposModificados.telephon && erroresFormulario.telephon}
						<span class="field-error">{erroresFormulario.telephon}</span>
					{/if}
				</div>

				<div class="input-group">
					<InputEmail
						identifier="email"
						name="Email"
						bind:value={contact.email}
						on:blur={() => handleBlur('email')}
					/>
					{#if camposModificados.email && erroresFormulario.email}
						<span class="field-error">{erroresFormulario.email}</span>
					{/if}
				</div>
			</div>

			<div class="fields-grid-2">
				<InputOptions
					identificador="typeContact"
					name="Tipo de Contacto"
					choices={typeContacts}
					value={contact.typeContact}
					on:change={(e) => {
						contact.typeContact = e.detail;
						const t = (e.detail || '').toLowerCase();
						if ((t.includes('agente') || t.includes('constructor') || t.includes('inmobiliaria') || t.includes('colaborador') || t.includes('asesor')) && !contact.procedencia) {
							contact.procedencia = 'S1';
						}
						if (isOwnerContactType(e.detail)) {
							contact.contactStage = 'OW';
						} else if (isOtherContactType(e.detail)) {
							contact.contactStage = 'NA';
						} else if (t.includes('arrendatario')) {
							const currentStage = String(contact.contactStage || '').toUpperCase();
							if (currentStage.includes('4') || currentStage.includes('A2')) {
								contact.contactStage = 'A2';
							} else if (!currentStage.startsWith('A')) {
								contact.contactStage = 'A1';
							}
						} else if (
							String(contact.contactStage || '').trim().toUpperCase() === 'OW' ||
							String(contact.contactStage || '').trim().toUpperCase() === 'NA'
						) {
							contact.contactStage = CANONICAL_STAGE_LABELS[1];
						}
					}}
				/>
				<InputOptions
					identificador="selecMC"
					name="Modo de Contacto"
					choices={modeContact}
					value={contact.selecMC}
					on:change={(e) => (contact.selecMC = e.detail)}
				/>
			</div>

			<!-- Si se selecciona Otro (Valuador, Broker, Notaría, Tramitador, etc.), se despliega Especialidad y Oficina sin etapa -->
			{#if isOtherType}
				<div class="agent-corporate-section other-operational-section" transition:slide={{ duration: 220 }}>
					<div class="fields-grid-2">
						<InputOptions
							identificador="operationalRole"
							name="Especialidad / Rol operativo"
							choices={operationalContactRoles}
							value={contact.operationalRole ? String(contact.operationalRole) : ''}
							on:change={(e) => (contact.operationalRole = e.detail)}
						/>
						<div class="input-group">
							<InputText
								identifier="otherCompany"
								name="Oficina / Notaría / Institución"
								bind:value={contact.company}
							/>
						</div>
					</div>
					<div class="owner-stage-badge other-stage-badge" title="Contactos operativos sin etapa del embudo (NA)">
						<span class="owner-stage-pill other-stage-pill">NA</span>
						<span class="owner-stage-label">Sin etapa asignada · Excluido de Copiloto IA y difusiones</span>
					</div>
				</div>
			{/if}

			<!-- Si se selecciona Agente Inmobiliario o Constructor, se despliegan Empresa y Tipo de Sinergia -->
			{#if isAgentType}
				<div class="agent-corporate-section" transition:slide={{ duration: 220 }}>
					<div class="inp__lat">
						<div class="input-group" style="width: 100%;">
							<InputText
								identifier="company"
								name={(contact.typeContact || '').toLowerCase().includes('constructor') ? 'Empresa / Constructora *' : 'Empresa / Inmobiliaria *'}
								bind:value={contact.company}
							/>
						</div>
					</div>

					<div class="inp__lat">
						<div class="synergy-field-wrapper">
							<span class="synergy-field-title">Tipo de Sinergia *:</span>
							<div class="synergy-radio-pills">
								<label class="synergy-pill" class:active={contact.procedencia === 'S1'}>
									<input type="radio" bind:group={contact.procedencia} value="S1" />
									<span class="synergy-pill-badge badge-s1">S1</span>
									<span class="synergy-pill-text">Sinergia 1 (Publicable · Sin marca de agua)</span>
								</label>

								<label class="synergy-pill" class:active={contact.procedencia === 'S2'}>
									<input type="radio" bind:group={contact.procedencia} value="S2" />
									<span class="synergy-pill-badge badge-s2">S2</span>
									<span class="synergy-pill-text">Sinergia 2 (No publicable · Sin marca de agua)</span>
								</label>

								<label class="synergy-pill" class:active={contact.procedencia === 'S3'}>
									<input type="radio" bind:group={contact.procedencia} value="S3" />
									<span class="synergy-pill-badge badge-s3">S3</span>
									<span class="synergy-pill-text">Sinergia 3 (No publicar · Con marca de agua)</span>
								</label>

								<label class="synergy-pill" class:active={contact.procedencia === 'MH'}>
									<input type="radio" bind:group={contact.procedencia} value="MH" />
									<span class="synergy-pill-badge badge-mh">MH</span>
									<span class="synergy-pill-text">Directa Match Home</span>
								</label>
							</div>
						</div>
					</div>
				</div>
			{/if}

			<div class="inp__lat">
				<textarea class="notes" placeholder="Notas adicionales..." bind:value={contact.notes}
				></textarea>
			</div>

			<!-- Agregar el componente de búsqueda aquí -->
			<div class="search-container">
				<Search
					placeHolder="Buscar propiedad..."
					bind:searchTerm
					on:input={() => searProp(searchTerm)}
				/>

				{#if showProp && propToRender.length > 0}
					<div class="search-results">
						{#each propToRender as property}
							<div class="property-item">
								<div class="card-wrapper">
									<CardProperty
										{property}
										selectable={true}
										isSelected={contact.propCont === property.public_id}
										onSelect={() => {
											contact.propCont = property.public_id;
											contact.publicUrl = getProposalUrl(property.public_id, {
												...contact,
												id: existingContact ? (existingContact.id || contact.id) : '',
												isNew: !existingContact
											}, contact.telephon);
											contact.selecTP = property.property_type || '';
											(contact.typeContact = convertOperationEbFb(property.selecTO) || ''),
												(contact.rangeProp = property.price ? ranPrice(property.price) : '');
											// Guardar la propiedad seleccionada en el store
											propertyStore.set(property);
											// Si se quisiera que el precio de la propiedad llene el presupuesto:
											// contact.budget = property.price || 0;
											// budgetStringForInput = String(contact.budget);
											propToRender = [];
											showProp = false;
											searchTerm = '';
										}}
									/>
								</div>
							</div>
						{/each}
					</div>
				{:else if showProp && searchTerm}
					<div class="no-results">No se encontraron propiedades</div>
				{/if}
			</div>

			<!-- Botón para mostrar campos adicionales -->
			<div class="form-actions">
				<Button
					element="button"
					type="button"
					variant="solid"
					style="background-color: #6b21a8; border-color: #6b21a8;"
					on:click={() => (showAdditionalFields = !showAdditionalFields)}
				>
					{showAdditionalFields ? 'Ocultar campos adicionales' : 'Mostrar campos adicionales'}
				</Button>
			</div>

			{#if showAdditionalFields}
				<div class="additional-fields">
					<div class="fields-grid-3">
						<InputOptions
							identificador="selecTP"
							name="Tipo de Propiedad"
							choices={typeProperties}
							value={contact.selecTP ? String(contact.selecTP) : ''}
							on:change={(e) => (contact.selecTP = e.detail)}
						/>

						<InputOptions
							identificador="modePay"
							name="Modo de Pago"
							choices={modePays}
							value={contact.modePay ? String(contact.modePay) : ''}
							on:change={(e) => (contact.modePay = e.detail)}
						/>

						{#if isOwnerType}
							<div class="owner-stage-badge" title="Los propietarios no pertenecen a una etapa del embudo">
								<span class="owner-stage-pill">OW</span>
								<span class="owner-stage-label">Propietario (Sin etapa)</span>
							</div>
						{:else if isOtherType}
							<div class="owner-stage-badge other-stage-badge" title="Contactos operativos sin etapa del embudo (NA)">
								<span class="owner-stage-pill other-stage-pill">NA</span>
								<span class="owner-stage-label">Otro · Sin etapa (NA)</span>
							</div>
						{:else if isInvestorType}
							<div class="owner-stage-badge investor-stage-badge" title="Inversionista sin etapa del embudo (INV)">
								<span class="owner-stage-pill investor-stage-pill">INV</span>
								<span class="owner-stage-label">Inversionista · Sin etapa (INV)</span>
							</div>
						{:else}
							<InputOptions
								identificador="contactStage"
								name="Etapa"
								choices={(contact.typeContact || '').toLowerCase().includes('arrendatario') ? arrendatarioStages : contStage}
								value={contact.contactStage ? String(contact.contactStage) : ''}
								on:change={(e) => (contact.contactStage = e.detail)}
							/>
						{/if}
					</div>
					<div class="fields-grid-2">
						<InputText identifier="budget" name="Presupuesto" bind:value={budgetStringForInput} />
						<InputOptions
							identificador="rangeProp"
							name="Rango de Propiedad"
							choices={range}
							value={contact.rangeProp ? String(contact.rangeProp) : ''}
							on:change={(e) => (contact.rangeProp = e.detail)}
						/>
					</div>

					<div class="fields-grid-2">
						<InputOptions
							identificador="numBeds"
							name="Recámaras"
							choices={oneToFive}
							value={contact.numBeds ? String(contact.numBeds) : ''}
							on:change={(e) => (contact.numBeds = e.detail)}
						/>
						<InputOptions
							identificador="numBaths"
							name="Baños Completos"
							choices={oneToFour}
							value={contact.numBaths ? String(contact.numBaths) : ''}
							on:change={(e) => (contact.numBaths = e.detail)}
						/>
					</div>

					<div class="fields-grid-2">
						<InputOptions
							identificador="halfBathroom"
							name="Medios Baños"
							choices={oneToThree}
							value={contact.halfBathroom ? String(contact.halfBathroom) : ''}
							on:change={(e) => (contact.halfBathroom = e.detail)}
						/>
						<InputOptions
							identificador="numParks"
							name="Estacionamientos"
							choices={oneToFour}
							value={contact.numParks ? String(contact.numParks) : ''}
							on:change={(e) => (contact.numParks = e.detail)}
						/>
					</div>

					<div class="widgets-grid-2">
						<Tags bind:propTags={contact.tagsProperty} />
						<Ubication bind:ubication={contact.locaProperty} />
					</div>
				</div>
			{/if}

			<div class="form-actions">
				<Button
					element="button"
					type="submit"
					variant="solid"
					disabled={isSubmitting || Object.values(erroresFormulario).some((error) => error)}
				>
					{isSubmitting ? 'Guardando...' : 'Guardar'}
				</Button>

				<Button element="button" type="button" variant="danger" on:click={onCancel}>
					Cancelar
				</Button>
			</div>
		</div>
	</form>
</div>

<!-- Notificación automática (solo errores) -->
{#if showNotification}
	<div class="auto-notification" class:show={showNotification}>
		<span class="notification-text">{notificationMessage}</span>
	</div>
{/if}

{#if showFooter}
	<!-- Aquí va el contenido del footer -->
{/if}

<style>
	.form-container {
		max-width: 800px;
		margin: 0 auto;
		padding: 20px;
		font-family: 'Poppins', sans-serif;
	}

	.title {
		text-align: center;
		color: #6b21a8;
		font-size: 1.5rem;
		font-weight: 600;
		margin-bottom: 2rem;
		padding-bottom: 1rem;
		border-bottom: 2px solid #6b21a8;
		font-family: 'Poppins', sans-serif;
	}

	.input-group {
		position: relative;
		flex: 1;
	}

	.field-error {
		color: #ff3e3e;
		font-size: 0.8rem;
		margin-top: 4px;
		position: absolute;
		bottom: -20px;
	}

	.error-message {
		background-color: #fff1f1;
		border: 1px solid #ff3e3e;
		color: #ff3e3e;
		padding: 10px;
		border-radius: 4px;
		margin-bottom: 20px;
	}

	.form-actions {
		display: flex;
		gap: 10px;
		justify-content: center;
		margin-top: 20px;
	}

	.features {
		display: flex;
		flex-direction: column;
		gap: 30px;
	}

	.inp__lat {
		display: flex;
		gap: 20px;
		position: relative;
		flex-wrap: wrap;
		justify-content: space-between;
	}

	:global(.inp__lat > div) {
		flex: 1;
		min-width: 150px;
	}

	.fields-grid-2 {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 18px;
		width: 100%;
		align-items: start;
	}

	.fields-grid-3 {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.35fr);
		gap: 16px;
		width: 100%;
		align-items: stretch;
	}

	.widgets-grid-2 {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 16px;
		width: 100%;
		align-items: stretch;
	}

	.widgets-grid-2 :global(.mainContainer) {
		width: 100%;
		height: 100%;
		margin: 0;
		box-sizing: border-box;
	}

	.form-container :global(.cont) {
		width: 100%;
		min-width: 0;
	}

	.form-container :global(.label__title) {
		display: block;
		width: 100%;
		box-sizing: border-box;
		padding: 6px;
	}

	.form-container :global(.in__sel) {
		display: block;
		width: 100%;
		min-width: 0;
		height: 36px;
		padding: 4px 10px;
		box-sizing: border-box;
		font-size: 0.85rem;
	}

	.form-container :global(.above) {
		min-width: auto;
		width: max-content;
		max-width: calc(100% - 20px);
		left: 12px;
		padding: 1px 8px;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		z-index: 2;
	}

	.form-container :global(.center) {
		min-width: auto;
	}

	.additional-fields {
		display: flex;
		flex-direction: column;
		gap: 22px;
		padding: 24px 20px 20px;
		border: 2px solid #6b21a8;
		border-radius: 10px;
		background-color: rgba(107, 33, 168, 0.05);
		margin: 10px 0;
		box-sizing: border-box;
	}

	.notes {
		width: 100%;
		min-height: 100px;
		padding: 10px;
		border: 1px solid #ccc;
		border-radius: 4px;
		resize: vertical;
	}

	.search-container {
		position: relative;
		width: 100%;
		z-index: 100;
	}

	.search-results {
		width: 100%;
		background: #1f1f1f;
		border: 1px solid rgba(255, 255, 255, 0.1);
		border-radius: 0 0 4px 4px; /* Opcional: ajustar si se ve raro sin el input arriba */
		box-shadow:
			0 2px 4px rgba(0, 0, 0, 0.3),
			0 8px 16px rgba(0, 0, 0, 0.5);
		z-index: 100;
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
		gap: 1rem;
		padding: 1rem;
		max-height: 850px; /* Limita la altura máxima en pantallas grandes */
		overflow-y: auto; /* Añade scroll vertical si es necesario */
		margin-top: 5px; /* Opcional: añade un pequeño espacio tras la barra de búsqueda */
	}

	.no-results {
		padding: 1rem;
		text-align: center;
		color: #ccc;
		background: #2a2a2a;
		border-radius: 4px;
		grid-column: 1 / -1;
	}

	.property-item {
		background: rgba(0, 0, 0, 0.2);
		border-radius: 8px;
		overflow: hidden;
		position: relative;
		transition:
			transform 0.2s,
			box-shadow 0.2s;
		cursor: pointer;
		z-index: 100;
	}

	.property-item:hover {
		transform: translateY(-5px);
	}

	.card-wrapper {
		position: relative;
		width: 100%;
		height: 100%;
		z-index: 100;
	}

	/* .property-table {
        width: 100%;
        border-collapse: separate;
        border-spacing: 10px 0;
    }
  
    .property-table td {
        padding: 0;
        border: none;
        width: 33.33%;
        vertical-align: top;
    } */

	:global(.property-table .in__sel) {
		width: 100%;
		font-size: 0.8rem;
		padding-right: 15px;
	}

	:global(.property-table .label__title) {
		width: 100%;
		font-size: 0.85rem;
	}

	@media (max-width: 720px) {
		.fields-grid-3 {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}

		.fields-grid-3 > :global(:nth-child(3)) {
			grid-column: 1 / -1;
		}
	}

	@media (max-width: 600px) {
		/* .property-table, .property-table tbody, .property-table tr {
            display: block;
            width: 100%;
        }
  
        .property-table td {
            display: block;
            width: 100%;
            margin-bottom: 10px;
        } */

		.inp__lat {
			flex-direction: column;
			gap: 15px;
		}

		.fields-grid-2,
		.fields-grid-3,
		.widgets-grid-2 {
			grid-template-columns: 1fr;
			gap: 18px;
		}

		.fields-grid-3 > :global(:nth-child(3)) {
			grid-column: auto;
		}

		/* Ajuste para pantallas angostas */
		.search-results {
			max-height: 80vh; /* Limitar altura en pantallas pequeñas usando viewport height */
		}
	}

	/* Estilos para notificación automática (solo errores) */
	.auto-notification {
		position: fixed;
		top: 20px;
		right: 20px;
		z-index: 9999;
		padding: 16px 24px;
		border-radius: 8px;
		box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
		font-family: 'Poppins', sans-serif;
		font-weight: 500;
		max-width: 400px;
		transform: translateX(120%);
		opacity: 0;
		transition: all 0.4s cubic-bezier(0.25, 0.46, 0.45, 0.94);
		will-change: transform, opacity;
		background-color: #ef4444;
		color: white;
		border-left: 4px solid #dc2626;
	}

	.auto-notification.show {
		transform: translateX(0);
		opacity: 1;
	}

	.notification-text {
		font-size: 14px;
		line-height: 1.4;
		white-space: nowrap;
	}

	/* Estilos para el contenedor y selector de Sinergia (Pills) */
	.agent-corporate-section {
		display: flex;
		flex-direction: column;
		width: 100%;
		gap: 12px;
		background: rgba(99, 102, 241, 0.04);
		border: 1px solid rgba(99, 102, 241, 0.15);
		border-radius: 8px;
		padding: 12px 14px;
		margin: 4px 0 8px;
		box-sizing: border-box;
	}

	.synergy-field-wrapper {
		display: flex;
		flex-direction: column;
		width: 100%;
		gap: 0.45rem;
		margin-top: 0.25rem;
		margin-bottom: 0.25rem;
	}

	.synergy-field-title {
		font-size: 0.82rem;
		font-weight: 600;
		color: var(--text-secondary, #cbd5e1);
		margin-bottom: 0.15rem;
	}

	.synergy-radio-pills {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		align-items: center;
		width: 100%;
	}

	.synergy-pill {
		display: inline-flex;
		align-items: center;
		gap: 0.45rem;
		padding: 0.45rem 0.75rem;
		background: rgba(16, 19, 34, 0.75);
		border: 1px solid rgba(99, 102, 241, 0.25);
		border-radius: 8px;
		cursor: pointer;
		transition: all 0.18s ease;
		user-select: none;
	}

	.synergy-pill input[type="radio"] {
		display: none;
	}

	.synergy-pill:hover {
		border-color: rgba(99, 102, 241, 0.5);
		background: rgba(99, 102, 241, 0.1);
	}

	.synergy-pill.active {
		border-color: #6366f1;
		background: rgba(99, 102, 241, 0.22);
		box-shadow: 0 0 0 1px rgba(99, 102, 241, 0.45);
	}

	.synergy-pill-badge {
		font-size: 0.75rem;
		font-weight: 700;
		padding: 0.1rem 0.4rem;
		border-radius: 4px;
		flex-shrink: 0;
	}

	.badge-s1 {
		background: rgba(16, 185, 129, 0.25);
		color: #34d399;
	}

	.badge-s2 {
		background: rgba(6, 182, 212, 0.25);
		color: #22d3ee;
	}

	.badge-s3 {
		background: rgba(245, 158, 11, 0.25);
		color: #fbbf24;
	}

	.badge-mh {
		background: rgba(99, 102, 241, 0.25);
		color: #818cf8;
	}

	.synergy-pill-text {
		font-size: 0.8rem;
		color: var(--text-secondary, #cbd5e1);
		font-weight: 500;
	}

	.owner-stage-badge {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 100%;
		min-height: 48px;
		box-sizing: border-box;
		gap: 0.55rem;
		padding: 0.55rem 0.85rem;
		border-radius: 8px;
		background: rgba(15, 118, 110, 0.16);
		border: 1px solid rgba(20, 184, 166, 0.45);
		color: #5eead4;
		font-size: 0.85rem;
		font-weight: 600;
		align-self: center;
	}

	.owner-stage-pill {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		padding: 0.18rem 0.45rem;
		border-radius: 5px;
		background: #0f766e;
		color: #ffffff;
		font-weight: 700;
		font-size: 0.78rem;
		letter-spacing: 0.5px;
	}

	.owner-stage-label {
		color: var(--text-secondary, #e2e8f0);
		font-weight: 500;
	}

	.other-operational-section {
		background: rgba(100, 116, 139, 0.08);
		border-color: rgba(148, 163, 184, 0.25);
	}

	.other-stage-badge {
		background: rgba(71, 85, 105, 0.22);
		border-color: rgba(148, 163, 184, 0.45);
		color: #cbd5e1;
	}

	.other-stage-pill {
		background: #64748b !important;
	}

	.investor-stage-badge {
		background: rgba(124, 58, 237, 0.16);
		border-color: rgba(167, 139, 250, 0.45);
		color: #ddd6fe;
	}

	.investor-stage-pill {
		background: #7c3aed !important;
	}
</style>
