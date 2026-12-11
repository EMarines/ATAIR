<script lang="ts">
	import '../styles/main.css';
	import { db, isSandbox, currentProjectId } from '$lib/firebase_toggle';
	import { collection, doc, limit, onSnapshot, orderBy, query } from 'firebase/firestore';
	import type { QuerySnapshot, DocumentData } from 'firebase/firestore';
	import {
		contactsStore,
		binnaclesStore,
		propertiesStore,
		propertiesEBStore,
		propertiesWAStore,
		waGroupSettingsStore,
		ebColleaguesStore
	} from '$lib/stores/dataStore';
	import type { Contact, Binnacle, Property, EbColleague, WaGroupSettings } from '$types';
	import { Navbar, Footer } from '$components';
	import NotificationContainer from '$lib/components/NotificationContainer.svelte';
	import WhatsappBroadcastMonitor from '$lib/components/WhatsappBroadcastMonitor.svelte';
	import {
		initializeAuthManager,
		authInitialized,
		userStore,
		userProfile,
		authLoading,
		isEmailAdmin
	} from '$lib/firebase/authManager';
	import { isPublicRoute, isUserRoute, isAdminOnlyRoute } from '$lib/config/routes';
	import { normalizeProperty } from '$lib/functions/normalizeProperty';
	import { page } from '$app/stores';
	import { goto } from '$app/navigation';
	import { onMount } from 'svelte';

	const unsubscribes: (() => void)[] = [];

	// Función para obtener la instancia de Firestore
	const getDb = () => db;

	let currentSetupRole: string | null = null;

	// Inicializar el gestor de autenticación al cargar la app
	onMount(async () => {
		await initializeAuthManager();
	});

	// Si tenemos perfil o usuario (desde caché local o autenticado), inicializar listeners de inmediato sin esperar
	$: if ($userProfile || $userStore) {
		const isAdmin = isEmailAdmin($userProfile?.email) || isEmailAdmin($userStore?.email) || $userProfile?.role === 'admin';
		const role = isAdmin ? 'admin' : ($userProfile?.role || 'user');
		if (currentSetupRole !== role) {
			currentSetupRole = role;
			setupFirestoreListeners($userProfile);
		}
	} else if ($authInitialized && !$userStore && !$userProfile) {
		currentSetupRole = null;
		cleanupListeners();
	}

	// Lógica de redirección global
	$: if ($authInitialized && !$authLoading) {
		handleRedirection($page.url.pathname, $userStore, $userProfile);
	}

	function handleRedirection(path: string, user: any, profile: any) {
		if (!$authInitialized) return;
		const isPublic = isPublicRoute(path);

		// 1. Caso: Usuario NO autenticado
		if (!user && !profile) {
			if (!isPublic) {
				goto('/login');
			}
			return;
		}

		// 2. Caso: Usuario autenticado intentando entrar al login
		if (path === '/login') {
			goto('/');
			return;
		}

		// 3. Caso: Usuario autenticado, verificar roles si el perfil está cargado
		const isAdmin = isEmailAdmin(user?.email) || isEmailAdmin(profile?.email) || profile?.role === 'admin';
		if ((profile || user) && !isAdmin) {
			// Si es un usuario básico y está en una ruta de admin, redirigir a propiedades
			if (isAdminOnlyRoute(path)) {
				goto('/properties');
			}
		}
	}

	function cleanupListeners() {
		unsubscribes.forEach((unsubscribe) => unsubscribe());
		unsubscribes.length = 0;
	}

	function setupFirestoreListeners(profile: any) {
		const isAdmin = isEmailAdmin(profile?.email) || isEmailAdmin($userStore?.email) || profile?.role === 'admin';

		// Limpiar listeners existentes para evitar duplicados
		cleanupListeners();

		// 1. SUSCRIPCIONES DE ADMIN (Contactos y Bitácoras)
		if (isAdmin) {
			unsubscribes.push(
				onSnapshot(
					collection(getDb(), 'contacts'),
					(snapshot: QuerySnapshot<DocumentData>) => {
						try {
							const datos = snapshot.docs
								.map((doc) => {
									try {
										const data = doc.data();
										if (!data) return null;

										const docId = doc.id && doc.id.trim() !== '' ? doc.id : null;
										if (!docId) return null;

										const rawType = data.typeContact || data.tipo || '';
										let cleanType = rawType;
										if (rawType === 'Cliente' || rawType === 'Venta') cleanType = 'Comprador';
										else if (rawType === 'Propietario') cleanType = 'Vendedor';
										else if (rawType === 'Inmobiliaria' || rawType === 'Colaborador') cleanType = 'Agente Inmobiliario';
										else if (rawType === 'Renta') cleanType = 'Arrendatario';

										return {
											id: docId,
											createdAt: data.createdAt || Date.now(),
											name: data.name || '',
											lastname: data.lastname || '',
											email: data.email || '',
											telephon: data.telephon || '',
											selecMC: data.selecMC || '',
											comContact: data.comContact || '',
											contactStage: data.contactStage || 0,
											isActive: data.isActive !== undefined ? data.isActive : true,
											properties: Array.isArray(data.properties) ? data.properties : [],
											budget: data.budget || 0,
											selecTP: data.selecTP || '',
											rangeProp: data.rangeProp || '',
											numBaths: data.numBaths || 0,
											numBeds: data.numBeds || 0,
											numParks: data.numParks || 0,
											halfBathroom: data.halfBathroom || '',
											locaProperty: Array.isArray(data.locaProperty) ? data.locaProperty : [],
											tagsProperty: Array.isArray(data.tagsProperty) ? data.tagsProperty : [],
											modePay: data.modePay || '',
											...data,
											typeContact: cleanType
										};
									} catch (docError) {
										return null;
									}
								})
								.filter((contact) => contact !== null && contact.id && contact.id.trim() !== '');

							if (datos.length > 0) {
								contactsStore.set(datos);
							}
						} catch (error) {
							console.error('Error al procesar los contactos:', error);
						}
					},
					(error) => console.error('Error en el listener de contactos:', error)
				)
			);

			unsubscribes.push(
				onSnapshot(
					query(collection(getDb(), 'binnacles'), orderBy('date', 'desc'), limit(800)),
					(snapshot: QuerySnapshot<DocumentData>) => {
						const binnacles = snapshot.docs.map((doc) => ({
							id: doc.id,
							...doc.data()
						})) as Binnacle[];
						binnaclesStore.set(binnacles);
					}
				)
			);
		} else {
			// Limpiar stores por seguridad si el rol cambia a no-admin
			contactsStore.set([]);
			binnaclesStore.set([]);
		}

		// 2. SUSCRIPCIONES PÚBLICAS (Propiedades L1 y Radar Bolsa EB L2)
		// Todos los usuarios autenticados pueden ver propiedades
		unsubscribes.push(
			onSnapshot(collection(getDb(), 'properties'), (snapshot: QuerySnapshot<DocumentData>) => {
				const datos = snapshot.docs.map((doc) => normalizeProperty(doc.data(), doc.id));
				propertiesStore.set(datos);
			})
		);

		unsubscribes.push(
			onSnapshot(
				collection(getDb(), 'propertiesEB'),
				(snapshot: QuerySnapshot<DocumentData>) => {
					const datos = snapshot.docs.map((doc) => normalizeProperty(doc.data(), doc.id));
					propertiesEBStore.set(datos);
				},
				(err) => console.warn('Listener propertiesEB:', err)
			)
		);

		unsubscribes.push(
			onSnapshot(
				collection(getDb(), 'eb_colleagues'),
				(snapshot: QuerySnapshot<DocumentData>) => {
					const cols = snapshot.docs.map((doc) => ({
						id: doc.id,
						...doc.data()
					})) as EbColleague[];
					ebColleaguesStore.set(cols);
				},
				(err) => console.warn('Listener eb_colleagues:', err)
			)
		);

		unsubscribes.push(
			onSnapshot(
				collection(getDb(), 'propertiesWA'),
				(snapshot: QuerySnapshot<DocumentData>) => {
					const datos = snapshot.docs.map((d) => normalizeProperty(d.data(), d.id));
					propertiesWAStore.set(datos);
				},
				(err) => console.warn('Listener propertiesWA:', err)
			)
		);

		unsubscribes.push(
			onSnapshot(
				doc(getDb(), 'wa_group_config', 'settings'),
				(snap) => {
					if (snap.exists()) {
						waGroupSettingsStore.set(snap.data() as WaGroupSettings);
					} else {
						waGroupSettingsStore.set(null);
					}
				},
				(err) => console.warn('Listener wa_group_config:', err)
			)
		);
	}
</script>

<div class="app-container">
	<NotificationContainer />
	<WhatsappBroadcastMonitor />

	{#if $authLoading && !$userStore && !$userProfile}
		<div class="loading-overlay">
			<div class="spinner"></div>
			<p>Cargando sesión...</p>
		</div>
	{:else}
		<header>
			<Navbar />
		</header>

		<main>
			{#if isSandbox}
				<div class="sandbox-banner">
					<div class="sandbox-left">
						<span class="sandbox-pill">🧪 MODO SANDBOX ACTIVO</span>
						<span class="sandbox-desc">
							Conectado a <strong>{currentProjectId}</strong>. Las propiedades creadas o editadas aquí no afectarán la base oficial de producción.
						</span>
					</div>
					<span class="sandbox-badge">Aislamiento Seguro</span>
				</div>
			{/if}
			<slot />
		</main>

		<Footer />
	{/if}
</div>

<style>
	.app-container {
		display: flex;
		flex-direction: column;
		min-height: 100vh;
		overflow-x: hidden; /* Prevenir scroll horizontal */
	}

	.loading-overlay {
		position: fixed;
		top: 0;
		left: 0;
		width: 100%;
		height: 100%;
		background: #111;
		display: flex;
		flex-direction: column;
		justify-content: center;
		align-items: center;
		z-index: 1000;
		color: white;
	}

	.spinner {
		width: 40px;
		height: 40px;
		border: 4px solid rgba(255, 255, 255, 0.1);
		border-left-color: #6b21a8;
		border-radius: 50%;
		animation: spin 1s linear infinite;
		margin-bottom: 1rem;
	}

	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}

	main {
		flex: 1;
		position: relative;
		width: 100%; /* Asegurar que main ocupe exactamente el ancho disponible */
	}

	/* === SANDBOX BANNER === */
	.sandbox-banner {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 0.75rem 1.5rem;
		background: linear-gradient(90deg, rgba(245, 158, 11, 0.18) 0%, rgba(217, 119, 6, 0.12) 100%);
		border-bottom: 1px solid rgba(245, 158, 11, 0.4);
		backdrop-filter: blur(8px);
	}

	.sandbox-left {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		flex-wrap: wrap;
	}

	.sandbox-pill {
		background: #f59e0b;
		color: #18181b;
		font-size: 0.72rem;
		font-weight: 800;
		padding: 0.2rem 0.6rem;
		border-radius: 9999px;
		letter-spacing: 0.04em;
		box-shadow: 0 2px 8px rgba(245, 158, 11, 0.35);
	}

	.sandbox-desc {
		color: #fef3c7;
		font-size: 0.85rem;
	}

	.sandbox-desc strong {
		color: #ffffff;
		font-family: monospace;
		background: rgba(0, 0, 0, 0.3);
		padding: 0.1rem 0.4rem;
		border-radius: 4px;
	}

	.sandbox-badge {
		font-size: 0.75rem;
		font-weight: 600;
		color: #f59e0b;
		border: 1px solid rgba(245, 158, 11, 0.5);
		background: rgba(245, 158, 11, 0.1);
		padding: 0.25rem 0.65rem;
		border-radius: 9999px;
		white-space: nowrap;
	}
</style>
