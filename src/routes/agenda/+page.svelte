<script lang="ts">
  import { onMount } from 'svelte';
  import { firebase } from '$lib/stores/firebaseStores';
  import { getFirebaseAuthHeaders } from '$lib/firebase/authHeaders';
  import type { Todo } from '$lib/types';
  import schedule from '$lib/images/schedule.png';
  import { systStatus, todoStore } from '$lib/stores/dataStore'
  import CopilotoCardDetails from '$lib/components/CopilotoCardDetails.svelte';
  import type { CopilotoAnalyzedCard } from '$lib/functions/copilotoAnalyzer';
  import {
    computeCompletedTasksStats,
    getTodoCompletedMs,
    isIgnoredTodoTitle,
    isTodoCompletedToday
  } from '$lib/functions/todoMetrics';
 
  interface TodoFormState {
      id?: string;
      task?: string;
      endTask?: string; // YYYY-MM-DD string for input binding
      timeTask?: string; // HH:MM string for input binding
      notes?: string;
      isCompleted?: boolean;
      createdAt?: number; // Keep original timestamp if editing
      type?: string;
      user?: string;
      googleTaskId?: string;
      googleEventId?: string;
      recurrence?: string;
      completedAt?: number | null;
      order?: number;
  }

  const RECURRENCE_OPTIONS = [
    { value: 'NONE', label: 'No se repite' },
    { value: 'DAILY', label: 'Todos los días' },
    { value: 'WEEKDAYS', label: 'Lunes a viernes (Días laborables)' },
    { value: 'WEEKLY', label: 'Cada semana' },
    { value: 'MONTHLY', label: 'Cada mes' },
    { value: 'YEARLY', label: 'Cada año' },
  ];

  function getRecurrenceLabel(val?: string): string {
    if (!val || val === 'NONE') return '';
    const found = RECURRENCE_OPTIONS.find(o => o.value === val);
    return found ? found.label : '';
  }

  function calculateNextRecurrenceDate(baseTimestamp: number, recurrence: string): number {
    const date = new Date(baseTimestamp);
    if (isNaN(date.getTime())) return Date.now() + 86400000;

    if (recurrence === 'DAILY') {
      date.setDate(date.getDate() + 1);
    } else if (recurrence === 'WEEKDAYS') {
      const day = date.getDay(); // 0 Sun, 1 Mon, ... 5 Fri, 6 Sat
      if (day === 5) {
        date.setDate(date.getDate() + 3); // Viernes -> Lunes
      } else if (day === 6) {
        date.setDate(date.getDate() + 2); // Sábado -> Lunes
      } else {
        date.setDate(date.getDate() + 1); // Dom-Jue -> Siguiente día
      }
    } else if (recurrence === 'WEEKLY') {
      date.setDate(date.getDate() + 7);
    } else if (recurrence === 'MONTHLY') {
      const currentDay = date.getDate();
      date.setMonth(date.getMonth() + 1);
      if (date.getDate() !== currentDay) {
        date.setDate(0); // Ajustar si el siguiente mes tiene menos días
      }
    } else if (recurrence === 'YEARLY') {
      date.setFullYear(date.getFullYear() + 1);
    } else {
      date.setDate(date.getDate() + 1);
    }

    return date.getTime();
  }

  function isToday(ts?: number): boolean {
    if (!ts || isNaN(ts)) return false;
    const d = new Date(ts);
    const now = new Date();
    return d.getFullYear() === now.getFullYear() &&
           d.getMonth() === now.getMonth() &&
           d.getDate() === now.getDate();
  }

  function isTodayOrOverdue(ts?: number): boolean {
    if (!ts || isNaN(ts)) return false;
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);
    return ts <= todayEnd.getTime();
  }

  function isOverdue(ts?: number): boolean {
    if (!ts || isNaN(ts)) return false;
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    return ts < todayStart.getTime();
  }

  let todos: Todo[] = [];
  $: pendingTodosCount = todos.filter(t => !t.isCompleted && !isIgnoredEvent(t.task)).length;
  let todo: TodoFormState = { recurrence: 'NONE' }; // Usar el tipo de estado del formulario
  let showForm = false;
  let isLoading = true;
  let error: string | null = null;
  let showCompletedAccordion = false;

  // Estado para el modal de Reloj con manecillas
  let showClockModal = false;
  let clockMode: 'hours' | 'minutes' = 'hours';
  let clockHour = 10;
  let clockMinute = 0;
  let clockPeriod: 'AM' | 'PM' = 'AM';

  const HOURS = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  const MINUTES = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
  const QUICK_TIMES = [
    { label: '08:00 AM', h: 8, m: 0, p: 'AM' as const },
    { label: '10:00 AM', h: 10, m: 0, p: 'AM' as const },
    { label: '12:00 PM', h: 12, m: 0, p: 'PM' as const },
    { label: '02:00 PM', h: 2, m: 0, p: 'PM' as const },
    { label: '04:30 PM', h: 4, m: 30, p: 'PM' as const },
    { label: '06:00 PM', h: 6, m: 0, p: 'PM' as const },
  ];

  $: isHourMode = clockMode === 'hours';
  $: currentVal = isHourMode ? clockHour : clockMinute;
  $: stepDeg = isHourMode ? 30 : 6;
  $: selRad = (currentVal * stepDeg - 90) * (Math.PI / 180);
  $: selX = Math.round(120 + 82 * Math.cos(selRad));
  $: selY = Math.round(120 + 82 * Math.sin(selRad));

  function openClockModal() {
    if (todo.timeTask) {
      const [hStr, mStr] = todo.timeTask.split(':');
      let h = parseInt(hStr, 10);
      if (isNaN(h)) h = 10;
      clockMinute = parseInt(mStr, 10);
      if (isNaN(clockMinute)) clockMinute = 0;

      if (h >= 12) {
        clockPeriod = 'PM';
        clockHour = h === 12 ? 12 : h - 12;
      } else {
        clockPeriod = 'AM';
        clockHour = h === 0 ? 12 : h;
      }
    } else {
      clockHour = 10;
      clockMinute = 0;
      clockPeriod = 'AM';
    }
    clockMode = 'hours';
    showClockModal = true;
  }

  function selectHour(h: number) {
    clockHour = h;
    clockMode = 'minutes';
  }

  function selectMinute(m: number) {
    clockMinute = m;
  }

  function applyQuickTime(item: typeof QUICK_TIMES[0]) {
    clockHour = item.h;
    clockMinute = item.m;
    clockPeriod = item.p;
    confirmClockTime();
  }

  function confirmClockTime() {
    let h24 = clockHour;
    if (clockPeriod === 'PM') {
      if (h24 < 12) h24 += 12;
    } else {
      if (h24 === 12) h24 = 0;
    }
    const hFormatted = String(h24).padStart(2, '0');
    const mFormatted = String(clockMinute).padStart(2, '0');
    todo.timeTask = `${hFormatted}:${mFormatted}`;
    showClockModal = false;
  }

  function clearClockTime() {
    todo.timeTask = '';
    showClockModal = false;
  }

  function formatTimeDisplay(timeStr?: string): string {
    if (!timeStr) return '';
    const [hStr, mStr] = timeStr.split(':');
    let h = parseInt(hStr, 10);
    const m = parseInt(mStr, 10);
    if (isNaN(h) || isNaN(m)) return timeStr;
    const period = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 || 12;
    return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${period}`;
  }

  function formatDateDisplay(dateStr?: string): string {
    if (!dateStr) return '';
    try {
      const parts = dateStr.split('-');
      if (parts.length === 3) {
        const [year, month, day] = parts;
        return `${day}/${month}/${year}`;
      }
      return dateStr;
    } catch {
      return dateStr || '';
    }
  }

  let dateInputRef: HTMLInputElement | null = null;
  function triggerDatePicker() {
    if (dateInputRef) {
      try {
        (dateInputRef as any).showPicker?.();
      } catch {}
      dateInputRef.focus();
    }
  }

  function handleDateInputClick(e: MouseEvent) {
    try {
      const target = e.currentTarget as any;
      target?.showPicker?.();
    } catch {}
  }

  function isIgnoredEvent(rawTitle?: string | null): boolean {
    return isIgnoredTodoTitle(rawTitle);
  }

  let selectedFilter: 'MY_DAY' | 'ALL' | 'COPILOTO' | 'TASKS' | 'CALENDAR' | 'CRM' = 'MY_DAY';
  let completedScope: 'TODAY' | 'ALL' = 'TODAY';
  let hideCompleted: boolean = false;
  let expandedCopilotoId: string | null = null;
  let isRunningCopiloto: boolean = false;
  let copilotoProgressText: string = '';
  let copilotoBannerMsg: string = '';
  let copilotoE3Quota: number = 15;
  let ciaDailyCap: { sentCount: number; dailyLimit: number; remaining: number; ciaAutonomyMode: string } | null = null;

  async function loadCiaDailyCap() {
      try {
          const headers = await getFirebaseAuthHeaders();
          if (!headers.Authorization) return;
          const res = await fetch('/api/copiloto/send-whatsapp', { headers });
          const data = await res.json().catch(() => null);
          if (res.ok && data?.ok) {
              ciaDailyCap = {
                  sentCount: Number(data.sentCount || 0),
                  dailyLimit: Number(data.dailyLimit || 15),
                  remaining: Number(data.remaining ?? 15),
                  ciaAutonomyMode: String(data.ciaAutonomyMode || 'assisted')
              };
          }
      } catch {
          // No bloquear la agenda si falla el cupo
      }
  }

  $: myDayPendingCount = todos.filter(t => !isIgnoredEvent(t.task) && !t.isCompleted && isTodayOrOverdue(Number(t.endTask))).length;
  $: copilotoCount = todos.filter(t => !isIgnoredEvent(t.task) && !t.isCompleted && (t.source === 'atair_copiloto' || t.type === 'ATAIR Copiloto')).length;
  $: tasksCount = todos.filter(t => !isIgnoredEvent(t.task) && !t.isCompleted && (t.source === 'google_tasks' || t.type === 'Google Tasks' || Boolean(t.googleTaskId))).length;
  $: calendarCount = todos.filter(t => !isIgnoredEvent(t.task) && !t.isCompleted && (t.source === 'google_calendar' || t.type === 'Google Calendar' || Boolean(t.googleEventId))).length;
  $: crmCount = todos.filter(t => !isIgnoredEvent(t.task) && !t.isCompleted && t.source !== 'atair_copiloto' && t.type !== 'ATAIR Copiloto' && !(t.source === 'google_tasks' || t.type === 'Google Tasks' || Boolean(t.googleTaskId)) && !(t.source === 'google_calendar' || t.type === 'Google Calendar' || Boolean(t.googleEventId))).length;
  $: allPendingCount = todos.filter(t => !isIgnoredEvent(t.task) && !t.isCompleted).length;

  // Filtrado reactivo base según pestaña seleccionada
  $: baseFilteredTodos = todos
      .filter(t => !isIgnoredEvent(t.task))
      .filter(t => {
        if (selectedFilter === 'MY_DAY') {
          if (!t.isCompleted) {
            return isTodayOrOverdue(Number(t.endTask));
          } else {
            return isTodoCompletedToday(t);
          }
        }
        if (selectedFilter === 'COPILOTO') {
          return t.source === 'atair_copiloto' || t.type === 'ATAIR Copiloto';
        }
        if (selectedFilter === 'TASKS') {
          return t.source === 'google_tasks' || t.type === 'Google Tasks' || Boolean(t.googleTaskId);
        }
        if (selectedFilter === 'CALENDAR') {
          return t.source === 'google_calendar' || t.type === 'Google Calendar' || Boolean(t.googleEventId);
        }
        if (selectedFilter === 'CRM') {
          return t.source !== 'atair_copiloto' && t.type !== 'ATAIR Copiloto' && !(t.source === 'google_tasks' || t.type === 'Google Tasks' || Boolean(t.googleTaskId)) && !(t.source === 'google_calendar' || t.type === 'Google Calendar' || Boolean(t.googleEventId));
        }
        return true;
      });

  // Lista de pendientes arriba (ordenadas por orden personalizado o cronológicamente)
  $: pendingTodosList = baseFilteredTodos
      .filter(t => !t.isCompleted)
      .sort((a, b) => {
        const orderA = a.order !== undefined && a.order !== null ? a.order : null;
        const orderB = b.order !== undefined && b.order !== null ? b.order : null;
        if (orderA !== null && orderB !== null && orderA !== orderB) {
          return orderA - orderB;
        }
        if (orderA !== null && orderB === null) return -1;
        if (orderA === null && orderB !== null) return 1;
        return Number(a.endTask) - Number(b.endTask);
      });

  // Lista de completadas abajo (por defecto solo las completadas HOY por fecha real de cierre, con toggle a historial)
  $: completedTodayList = baseFilteredTodos
      .filter(t => t.isCompleted && isTodoCompletedToday(t))
      .sort((a, b) => (getTodoCompletedMs(b) || 0) - (getTodoCompletedMs(a) || 0));

  $: completedAllFilteredList = baseFilteredTodos
      .filter(t => t.isCompleted)
      .sort((a, b) => (getTodoCompletedMs(b) || Number(b.endTask) || 0) - (getTodoCompletedMs(a) || Number(a.endTask) || 0));

  $: completedTodosList =
      selectedFilter === 'MY_DAY' || completedScope === 'TODAY'
          ? completedTodayList
          : completedAllFilteredList;

  $: agendaCompletedStats = computeCompletedTasksStats(todos);

  // Compatibilidad
  $: sortedTodos = [...pendingTodosList, ...completedTodosList];

  // Control de Reordenamiento Vertical (Drag & Drop y Flechas)
  let draggedTodoId: string | null = null;
  let dragOverTodoId: string | null = null;

  function handleDragStart(e: DragEvent, id: string) {
    draggedTodoId = id;
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', id);
    }
  }

  function handleDragOver(e: DragEvent, id: string) {
    e.preventDefault();
    if (draggedTodoId && draggedTodoId !== id) {
      dragOverTodoId = id;
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'move';
      }
    }
  }

  function handleDragLeave(id: string) {
    if (dragOverTodoId === id) {
      dragOverTodoId = null;
    }
  }

  async function handleDrop(e: DragEvent, targetId: string) {
    e.preventDefault();
    if (!draggedTodoId || draggedTodoId === targetId) {
      draggedTodoId = null;
      dragOverTodoId = null;
      return;
    }

    const list = [...pendingTodosList];
    const fromIdx = list.findIndex(t => t.id === draggedTodoId);
    const toIdx = list.findIndex(t => t.id === targetId);

    if (fromIdx !== -1 && toIdx !== -1) {
      const [moved] = list.splice(fromIdx, 1);
      list.splice(toIdx, 0, moved);
      await applyAndPersistOrder(list);
    }

    draggedTodoId = null;
    dragOverTodoId = null;
  }

  function handleDragEnd() {
    draggedTodoId = null;
    dragOverTodoId = null;
  }

  async function moveTodoVertical(id: string, direction: 'UP' | 'DOWN') {
    const list = [...pendingTodosList];
    const idx = list.findIndex(t => t.id === id);
    if (idx === -1) return;

    const targetIdx = direction === 'UP' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= list.length) return;

    const temp = list[idx];
    list[idx] = list[targetIdx];
    list[targetIdx] = temp;

    await applyAndPersistOrder(list);
  }

  async function applyAndPersistOrder(reorderedList: Todo[]) {
    // Optimistic UI update
    reorderedList.forEach((item, index) => {
      const newOrder = (index + 1) * 10;
      item.order = newOrder;

      const masterIdx = todos.findIndex(t => t.id === item.id);
      if (masterIdx !== -1) {
        todos[masterIdx].order = newOrder;
      }
      firebase.update('todos', item.id, { order: newOrder }).catch((e) => console.warn('Error guardando order en Firestore:', e));
    });

    todos = [...todos];
  }

  let isSyncingGoogle = false;

  // Gestión de Tombstones (IDs eliminados recientemente para evitar resurrección zombie)
  function getTombstones(key: string): Set<string> {
    try {
      if (typeof window === 'undefined') return new Set();
      const raw = localStorage.getItem(key);
      if (!raw) return new Set();
      const data: Record<string, number> = JSON.parse(raw);
      const now = Date.now();
      const valid = new Set<string>();
      const cleanData: Record<string, number> = {};
      for (const [id, ts] of Object.entries(data)) {
        if (now - ts < 7 * 24 * 60 * 60 * 1000) {
          valid.add(id);
          cleanData[id] = ts;
        }
      }
      localStorage.setItem(key, JSON.stringify(cleanData));
      return valid;
    } catch {
      return new Set();
    }
  }

  function addTombstone(key: string, id: string) {
    try {
      if (typeof window === 'undefined' || !id) return;
      const raw = localStorage.getItem(key);
      const data: Record<string, number> = raw ? JSON.parse(raw) : {};
      data[id] = Date.now();
      localStorage.setItem(key, JSON.stringify(data));
    } catch {}
  }

  function parseDateAndTimeToChihuahua(rawStr?: string | null) {
    if (!rawStr) return { timestamp: Date.now(), timeString: '' };
    const str = String(rawStr).trim();

    // Si viene como fecha pura YYYY-MM-DD o formato Google Tasks YYYY-MM-DDT00:00:00.000Z (cero UTC)
    const pureDateMatch = str.match(/^(\d{4}-\d{2}-\d{2})(?:T00:00:00(?:\.000)?Z?)?$/);
    if (pureDateMatch) {
      const [y, m, d] = pureDateMatch[1].split('-').map(Number);
      // Fijar al mediodía local para ser inmune a desfases UTC y cambios de huso horario
      const dateObj = new Date(y, m - 1, d, 12, 0, 0);
      return { timestamp: dateObj.getTime(), timeString: '' };
    }

    const dateObj = new Date(str);
    if (isNaN(dateObj.getTime())) return { timestamp: Date.now(), timeString: '' };

    try {
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Chihuahua',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      });
      const parts = formatter.formatToParts(dateObj);
      const getPart = (type: string) => parts.find((p) => p.type === type)?.value || '00';
      const y = parseInt(getPart('year'), 10);
      const m = parseInt(getPart('month'), 10) - 1;
      const day = parseInt(getPart('day'), 10);
      let h = parseInt(getPart('hour'), 10);
      if (h === 24) h = 0;
      const min = parseInt(getPart('minute'), 10);
      const localD = new Date(y, m, day, h, min, 0, 0);
      return {
        timestamp: localD.getTime(),
        timeString: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
      };
    } catch {
      return { timestamp: dateObj.getTime(), timeString: '' };
    }
  }

  async function syncFromGoogle() {
    if (isSyncingGoogle) return;
    isSyncingGoogle = true;

    try {
      console.log('🔄 [Agenda] Sincronizando con Google mediante backend /api/sync/trigger...');
      const res = await fetch('/api/sync/trigger', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      if (res.ok) {
        const data = await res.json();
        console.log('✅ [Agenda] Sincronización exitosa desde backend:', data);
      }
      await loadTodos();
      console.log('✅ [Agenda] Sincronización con Google finalizada');
    } catch (e) {
      console.warn('⚠️ [Agenda] Error durante la sincronización:', e);
    } finally {
      isSyncingGoogle = false;
    }
  }

  // Cargar todos al montar el componente y disparar sincronización en background
  onMount(async () => {
      await loadTodos();
      loadCiaDailyCap();
      syncFromGoogle();
  });

  async function loadTodos() {
      isLoading = true;
      error = null;

      try {
          const result = await firebase.get('todos');
          if (result.success) {
              const allDocs = (result.data as any[]).map(t => ({
                  ...t,
                  endTask: Number(t.endTask),
                  completedAt: t.completedAt ? Number(t.completedAt) : undefined,
                  recurrence: t.recurrence || 'NONE',
                  order: t.order !== undefined && t.order !== null ? Number(t.order) : undefined
              })).filter(t => !isNaN(t.endTask));

              const cleanDocs: Todo[] = [];
              for (const t of allDocs) {
                if (isIgnoredEvent(t.task)) {
                  // Purgar de Firestore silenciosamente
                  firebase.delete('todos', t.id).catch(() => {});
                } else {
                  cleanDocs.push(t as Todo);
                }
              }
              todos = cleanDocs;
          } else {
              error = result.error as string;
          }
      } catch (err) {
          console.error("Error loading todos:", err);
          error = 'Error al cargar las tareas';
      } finally {
          isLoading = false;
      }
  }

  // --- INICIO: Funciones auxiliares para formateo de fecha/hora local ---
  // Función auxiliar para convertir timestamp a YYYY-MM-DD local (para input date)
  function formatTimestampToLocalDateInputString(timestamp: number | undefined | string): string {
      if (timestamp === undefined || timestamp === null || timestamp === '') return '';
      try {
          const date = new Date(Number(timestamp));
          if (isNaN(date.getTime())) return ''; // Validar fecha

          const year = date.getFullYear();
          const month = (date.getMonth() + 1).toString().padStart(2, '0'); // Mes es 0-indexado
          const day = date.getDate().toString().padStart(2, '0');
          return `${year}-${month}-${day}`;
      } catch (e) {
          console.error("Error formatting timestamp to date string:", e);
          return '';
      }
  }

  // Función auxiliar para convertir timestamp a HH:MM local (para input time)
  function formatTimestampToLocalTimeInputString(timestamp: number | undefined | string): string {
       if (timestamp === undefined || timestamp === null || timestamp === '') return '';
       try {
          const date = new Date(Number(timestamp));
           if (isNaN(date.getTime())) return ''; // Validar fecha

          const hours = date.getHours().toString().padStart(2, '0');
          const minutes = date.getMinutes().toString().padStart(2, '0');
          return `${hours}:${minutes}`;
      } catch (e) {
          console.error("Error formatting timestamp to time string:", e);
          return '';
      }
  }
  // --- FIN: Funciones auxiliares para formateo de fecha/hora local ---


  // Función para formatear fecha y hora para mostrar (MODIFICADA para usar timeString)
  function formatDateTime(todoItem: Todo | undefined | null): string {
      if (!todoItem || todoItem.endTask === undefined || todoItem.endTask === null) return 'Fecha inválida';

      try {
          const timestamp = Number(todoItem.endTask);
          if (isNaN(timestamp)) return 'Fecha inválida';
          const date = new Date(timestamp);
          if (isNaN(date.getTime())) return 'Fecha inválida';

          if (todoItem.timeString) {
              return new Intl.DateTimeFormat('es-MX', {
                  weekday: 'short',
                  day: '2-digit',
                  month: 'short',
                  year: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                  hour12: true
              }).format(date);
          } else {
              return new Intl.DateTimeFormat('es-MX', {
                  weekday: 'short',
                  day: '2-digit',
                  month: 'short',
                  year: 'numeric'
              }).format(date);
          }
      } catch (e) {
          console.error("Error formatting date time:", e);
          return 'Error al formatear';
      }
  }

  // --- Sincronización con Google Tasks ---
  async function syncTaskWithGoogle(action: 'CREATE' | 'UPDATE' | 'DELETE', taskPayload: {
      todoId?: string;
      googleTaskId?: string;
      title?: string;
      notes?: string;
      dueDate?: string;
      status?: string;
      isCompleted?: boolean;
  }) {
      try {
          const res = await fetch('/api/tasks/google-sync', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action, ...taskPayload }),
              keepalive: true
          });
          if (res.ok) {
              return await res.json();
          }
      } catch (e) {
          console.warn('[Agenda Google Tasks Sync] Error de conexión:', e);
      }
      return null;
  }

   // --- INICIO: Función para agregar/editar todo ---
   async function handleAddTodo() {
      if (!todo.task || todo.task.trim() === '') {
          alert('Por favor ingresa un título o descripción para la tarea');
          return;
      }
      const dateString = todo.endTask; // 'YYYY-MM-DD'
      const timeInputString = todo.timeTask; // 'HH:MM' o '' si está vacío

      if (!dateString) {
          alert('Por favor selecciona una fecha');
          return;
      }

      const dateParts = dateString.split('-');
      const year = parseInt(dateParts[0], 10);
      const monthIndex = parseInt(dateParts[1], 10) - 1;
      const day = parseInt(dateParts[2], 10);

      let hours = 12;
      let minutes = 0;
      let finalTimeStringForDb = '';

      if (timeInputString) {
          const timeParts = timeInputString.split(':');
          hours = parseInt(timeParts[0], 10);
          minutes = parseInt(timeParts[1], 10);
          finalTimeStringForDb = timeInputString;
      }

      const localDate = new Date(year, monthIndex, day, hours, minutes, 0, 0);

      if (isNaN(localDate.getTime())) {
          alert('Fecha u hora inválida.');
          return;
      }

      const finalTimestamp = localDate.getTime();

      const todoData: Omit<Todo, 'id'> & { googleTaskId?: string; googleEventId?: string; source?: string } = {
          task: todo.task.trim(),
          endTask: finalTimestamp,
          notes: todo.notes?.trim() || '',
          isCompleted: todo.isCompleted ?? false,
          createdAt: todo.createdAt || Date.now(),
          type: todo.type || 'Google Tasks',
          source: (todo as any).source || 'google_tasks',
          user: todo.user || '',
          timeString: finalTimeStringForDb,
          recurrence: todo.recurrence || 'NONE',
          completedAt: todo.isCompleted ? (todo.completedAt || Date.now()) : null,
          ...(todo.order !== undefined ? { order: todo.order } : {}),
          ...(todo.googleTaskId ? { googleTaskId: todo.googleTaskId } : {}),
          ...(todo.googleEventId ? { googleEventId: todo.googleEventId } : {})
      };

      try {
          let result;
          if ($systStatus === "editing") {
              if (!todo.id) throw new Error("Falta el ID del todo a editar");
              const editedTodoId = todo.id;

              result = await firebase.update('todos', editedTodoId, todoData);
              if (!result.success) throw new Error(result.error as string || 'Error al actualizar');

              const dueIso = `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00.000Z`;
              if (todo.googleTaskId) {
                  syncTaskWithGoogle('UPDATE', {
                      googleTaskId: todo.googleTaskId,
                      title: todoData.task,
                      notes: todoData.notes,
                      dueDate: dueIso,
                      isCompleted: todoData.isCompleted,
                      status: todoData.isCompleted ? 'completed' : 'needsAction'
                  });
              }

              if (editedTodoId) {
                  const newMap = new Map(activeActions);
                  newMap.delete(editedTodoId);
                  activeActions = newMap;
              }

          } else {
              const dueIso = `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00.000Z`;
              const gRes = await syncTaskWithGoogle('CREATE', {
                  title: todoData.task,
                  notes: todoData.notes,
                  dueDate: dueIso,
                  isCompleted: false
              });

              if (gRes?.googleTaskId) {
                  (todoData as any).googleTaskId = gRes.googleTaskId;
              }

              result = await firebase.add('todos', todoData);
              if (!result.success) throw new Error(result.error as string || 'Error al añadir');
          }

          await loadTodos();
          todo = { recurrence: 'NONE' };
          $systStatus = "";
          showForm = false;

      } catch (err: any) {
          console.error("Error guardando tarea:", err);
          alert('Error al guardar la tarea: ' + err.message);
      }
  }

  async function handleDeleteTodo(id: string) {
      if (!confirm('¿Estás seguro de eliminar esta tarea?')) return;

      try {
          const todoToDelete = todos.find(t => t.id === id);
          if ((todoToDelete as any)?.googleTaskId) {
              const gTaskId = (todoToDelete as any).googleTaskId;
              addTombstone('atair_deleted_google_tasks', gTaskId);
              await syncTaskWithGoogle('DELETE', {
                  googleTaskId: gTaskId
              });
          }

          if ((todoToDelete as any)?.googleEventId) {
              const gEventId = (todoToDelete as any).googleEventId;
              addTombstone('atair_deleted_google_events', gEventId);
          }

          const result = await firebase.delete('todos', id);
          if (!result.success) throw new Error(result.error as string);
          todos = todos.filter(t => t.id !== id);
      } catch (err: any) {
          alert('Error al eliminar la tarea: ' + err.message);
          await loadTodos();
      }
  }

  async function handleUpdateTodo(todoToUpdate: Todo) {
      const willBeCompleted = !todoToUpdate.isCompleted;
      const now = Date.now();
      const updateData: any = { 
        isCompleted: willBeCompleted,
        completedAt: willBeCompleted ? now : null
      };

      const result = await firebase.update('todos', todoToUpdate.id, updateData);
      if (result.success) {
          // Si se completó una tarea periódica (recurrente), programamos automáticamente el siguiente ciclo
          if (willBeCompleted && todoToUpdate.recurrence && todoToUpdate.recurrence !== 'NONE') {
              const nextTimestamp = calculateNextRecurrenceDate(Number(todoToUpdate.endTask), todoToUpdate.recurrence);
              const nextDateObj = new Date(nextTimestamp);
              const dueIso = `${nextDateObj.getFullYear()}-${String(nextDateObj.getMonth() + 1).padStart(2, '0')}-${String(nextDateObj.getDate()).padStart(2, '0')}T00:00:00.000Z`;

              const nextTodoData: any = {
                  task: todoToUpdate.task,
                  endTask: nextTimestamp,
                  timeString: todoToUpdate.timeString || '',
                  notes: todoToUpdate.notes || '',
                  isCompleted: false,
                  createdAt: Date.now(),
                  type: todoToUpdate.type || 'Google Tasks',
                  source: (todoToUpdate as any).source || 'google_tasks',
                  user: todoToUpdate.user || '',
                  recurrence: todoToUpdate.recurrence
              };

              if ((todoToUpdate as any)?.googleTaskId || todoToUpdate.source === 'google_tasks' || todoToUpdate.type === 'Google Tasks') {
                  const gRes = await syncTaskWithGoogle('CREATE', {
                      title: nextTodoData.task,
                      notes: nextTodoData.notes,
                      dueDate: dueIso,
                      isCompleted: false
                  });
                  if (gRes?.googleTaskId) {
                      nextTodoData.googleTaskId = gRes.googleTaskId;
                  }
              }

              await firebase.add('todos', nextTodoData);
          }

          if ((todoToUpdate as any)?.googleTaskId) {
              syncTaskWithGoogle('UPDATE', {
                  googleTaskId: (todoToUpdate as any).googleTaskId,
                  isCompleted: willBeCompleted,
                  status: willBeCompleted ? 'completed' : 'needsAction'
              });
          }

          const index = todos.findIndex(t => t.id === todoToUpdate.id);
          if (index !== -1) {
              todos[index] = { 
                ...todos[index], 
                isCompleted: willBeCompleted,
                completedAt: willBeCompleted ? now : undefined
              };
              todos = [...todos];

              const newMap = new Map(activeActions);
              newMap.delete(todoToUpdate.id);
              activeActions = newMap;
          }
          await loadTodos();
      } else {
          const errStr = String(result.error || '').toLowerCase();
          if (errStr.includes('not-found') || errStr.includes('no document to update')) {
              todos = todos.filter(t => t.id !== todoToUpdate.id);
              await loadTodos();
          } else {
              alert('Error al actualizar estado: ' + result.error);
          }
      }
  }

  function editTodo(todoToEdit: Todo) {
      const endTaskString = formatTimestampToLocalDateInputString(todoToEdit.endTask);
      const timeTaskString = todoToEdit.timeString || '';

      todo = {
          id: todoToEdit.id,
          task: todoToEdit.task,
          endTask: endTaskString,
          timeTask: timeTaskString,
          notes: todoToEdit.notes,
          isCompleted: todoToEdit.isCompleted,
          createdAt: todoToEdit.createdAt,
          type: todoToEdit.type,
          user: todoToEdit.user,
          googleTaskId: (todoToEdit as any).googleTaskId || '',
          googleEventId: (todoToEdit as any).googleEventId || '',
          recurrence: todoToEdit.recurrence || 'NONE',
          completedAt: todoToEdit.completedAt,
          order: todoToEdit.order
      };

      $systStatus = "editing";
      showForm = true;
      setTimeout(() => {
          const formElement = document.querySelector('.card-form');
          formElement?.scrollIntoView({ behavior: 'smooth' });
      }, 50);
  }

  let activeActions = new Map<string, boolean>();
  let hoverTooltip: {
      visible: boolean;
      x: number;
      y: number;
      placement: 'top' | 'bottom';
      title: string;
      notes: string;
      dateLabel: string;
  } = { visible: false, x: 0, y: 0, placement: 'top', title: '', notes: '', dateLabel: '' };

  function showHoverTooltip(e: MouseEvent, item: Todo) {
      if (typeof window === 'undefined') return;
      const target = e.currentTarget as HTMLElement | null;
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const x = Math.min(Math.max(16, rect.left), Math.max(16, window.innerWidth - 400));
      const placement: 'top' | 'bottom' = rect.top > 180 ? 'top' : 'bottom';
      const y = placement === 'top' ? rect.top - 10 : rect.bottom + 10;
      hoverTooltip = {
          visible: true,
          x,
          y,
          placement,
          title: item.task || '',
          notes: item.notes || '',
          dateLabel: formatDateTime(item)
      };
  }

  function hideHoverTooltip() {
      if (hoverTooltip.visible) {
          hoverTooltip = { ...hoverTooltip, visible: false };
      }
  }

  function toggleActions(todoId: string) {
      hideHoverTooltip();
      const target = todos.find(t => t.id === todoId);
      if (target && (target.source === 'atair_copiloto' || target.type === 'ATAIR Copiloto')) {
          expandedCopilotoId = expandedCopilotoId === todoId ? null : todoId;
          return;
      }
      const newMap = new Map(activeActions);
      if (newMap.get(todoId)) {
          newMap.delete(todoId);
      } else {
          newMap.clear();
          newMap.set(todoId, true);
      }
      activeActions = newMap;
  }

  async function parseApiJsonSafe(res: Response, fallbackError: string) {
      const rawText = await res.text();
      let data: any = null;
      try {
          data = rawText ? JSON.parse(rawText) : null;
      } catch {
          data = null;
      }
      if (!res.ok || !data?.success) {
          const message =
              data?.error ||
              (res.status === 504
                  ? 'El servidor tardó demasiado en responder (504 Timeout). Intenta de nuevo en unos segundos.'
                  : rawText
                      ? `Error del servidor (${res.status}): ${rawText.slice(0, 140)}`
                      : fallbackError);
          throw new Error(message);
      }
      return data;
  }

  async function runCopilotoRoutine() {
      if (isRunningCopiloto) return;
      isRunningCopiloto = true;
      copilotoBannerMsg = '';
      copilotoProgressText = 'Planificando...';

      try {
          const planRes = await fetch('/api/copiloto/plan-candidates', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                  e4Quota: 6,
                  e2Quota: 4,
                  e1Quota: 4,
                  e3Quota: 1,
                  maxTotalCandidates: 15,
                  gracePeriodHours: 48
              })
          });
          const planData = await parseApiJsonSafe(
              planRes,
              'No se pudo planificar la rutina del Copiloto.'
          );

          const candidates = Array.isArray(planData.candidates) ? planData.candidates : [];
          if (candidates.length === 0) {
              copilotoBannerMsg = '✅ Todo al día: no hay leads pendientes nuevos para Copiloto hoy.';
              return;
          }

          selectedFilter = 'COPILOTO';
          const BATCH_SIZE = 4;
          let createdCount = 0;

          for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
              const batch = candidates.slice(i, i + BATCH_SIZE);
              copilotoProgressText = `Analizando ${Math.min(i + batch.length, candidates.length)}/${candidates.length}...`;

              const analyzeRes = await fetch('/api/copiloto/analyze-batch', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ candidates: batch })
              });
              const analyzeData = await parseApiJsonSafe(
                  analyzeRes,
                  'Error analizando lote con IA.'
              );

              const cards: CopilotoAnalyzedCard[] = Array.isArray(analyzeData.results) ? analyzeData.results : [];
              for (const card of cards) {
                  const newTodoPayload: Record<string, any> = {
                      task: card.taskTitle,
                      endTask: Date.now(),
                      notes: card.objective,
                      isCompleted: false,
                      createdAt: Date.now(),
                      type: 'ATAIR Copiloto',
                      source: 'atair_copiloto',
                      user: '',
                      timeString: '',
                      recurrence: 'NONE',
                      completedAt: null,
                      order: (todos?.length || 0) + createdCount + 1,
                      copilotoMeta: {
                          contactId: card.contactId,
                          fullName: card.fullName,
                          telephon: card.telephon,
                          stage: card.stage,
                          priority: card.priority,
                          isE1Over10Days: card.isE1Over10Days,
                          e1Step: card.e1Step,
                          e2Step: card.e2Step,
                          missingProfileFields: card.missingProfileFields || [],
                          askIfSellingProperty: card.askIfSellingProperty ?? false,
                          isColdOver180Days: card.isColdOver180Days,
                          isColdOver2y: card.isColdOver2y ?? false,
                          coldStep: card.coldStep,
                          repliedToStep1: card.repliedToStep1,
                          daysSinceLastTouch: card.daysSinceLastTouch ?? null,
                          isE4SaturationCheckIn: card.isE4SaturationCheckIn ?? false,
                          e4SaturationStep: card.e4SaturationStep,
                          isPausedCheckIn: card.isPausedCheckIn,
                          pausedReactivateAt: card.pausedReactivateAt ?? null,
                          inboundStopIntent: card.inboundStopIntent || 'none',
                          inboundStopReason: card.inboundStopReason || '',
                          lastInboundText: card.lastInboundText || '',
                          waWindowExpiresAtMs: card.waWindowExpiresAtMs ?? null,
                          lastInboundMs: card.lastInboundMs ?? null,
                          runDate: planData.runDate,
                          action: card.action,
                          objective: card.objective,
                          why: card.why,
                          recommendedExecution: card.recommendedExecution,
                          whatsappDraft: card.whatsappDraft,
                          suggestedStageChange: card.suggestedStageChange,
                          propertyIds: card.propertyIds,
                          propertyLinks: card.propertyLinks,
                          e3FormUrl: card.e3FormUrl,
                          callsWithoutReply: card.callsWithoutReply,
                          propertySendsWithoutReply: card.propertySendsWithoutReply,
                          proposedClose: false
                      }
                  };
                  await firebase.add('todos', newTodoPayload);
                  createdCount++;
              }

              await loadTodos();
          }

          const refillLabel = planData?.isRefill ? ' 🔄 (recarga adicional 50%)' : '';
          const pauLabel = planData.counts?.pausedCheckIn ? `, PAU: ${planData.counts.pausedCheckIn}` : '';
          copilotoBannerMsg = `⚡ Copiloto listo: ${createdCount} ${createdCount === 1 ? 'tarjeta generada' : 'tarjetas generadas'}${refillLabel} (E1: ${planData.counts?.e1 || 0}, E2: ${planData.counts?.e2 || 0}, E4: ${planData.counts?.e4 || 0}, E3: ${(planData.counts?.e3Recent || 0) + (planData.counts?.e3Cold || 0)}${pauLabel}).`;
      } catch (err: any) {
          console.error('[Agenda Copiloto] Error:', err);
          copilotoBannerMsg = '⚠️ ' + (err?.message || 'Error ejecutando ATAIR Copiloto.');
      } finally {
          isRunningCopiloto = false;
          copilotoProgressText = '';
      }
  }

  function cancel() {
      todo = { recurrence: 'NONE' };
      $systStatus = "";
      showForm = false;
  }

  function toggleNewTaskForm() {
      if (showForm) {
          cancel();
      } else {
          todo = {
              endTask: formatTimestampToLocalDateInputString(Date.now()),
              timeTask: '',
              recurrence: 'NONE'
          };
          $systStatus = "";
          showForm = true;
      }
  }
</script>

<div class="agenda-page-container">
  <div class="agenda-main-card">
    
    <!-- ENCABEZADO CON BOTÓN + TAREA -->
    <div class="agenda-header-row">
      <div class="header-left">
        <div class="header-badge-tag">
          <i class="fa-solid fa-calendar-days"></i>
          <span>Gestión de Citas y Pendientes</span>
        </div>
        <div class="title-with-count">
          <h1 class="main-title">Agenda</h1>
          <span class="todos-count-pill">{pendingTodosCount} {pendingTodosCount === 1 ? 'tarea pendiente' : 'tareas pendientes'}</span>
          <span
            class="completed-today-pill"
            title={`Completadas · Hoy: ${agendaCompletedStats.today} | Semana: ${agendaCompletedStats.thisWeek} | Mes: ${agendaCompletedStats.thisMonth}`}
          >
            ✓ {agendaCompletedStats.today} hoy
          </span>
          {#if ciaDailyCap}
            <span
              class="cia-cap-pill"
              class:cap-warn={ciaDailyCap.dailyLimit > 0 && ciaDailyCap.sentCount / ciaDailyCap.dailyLimit >= 0.8 && ciaDailyCap.sentCount < ciaDailyCap.dailyLimit}
              class:cap-full={ciaDailyCap.sentCount >= ciaDailyCap.dailyLimit}
              title={`Cupo diario anti-ban vía Zernio Oficial · Restantes: ${ciaDailyCap.remaining} · Modo: ${ciaDailyCap.ciaAutonomyMode}`}
            >
              🛡️ Zernio CIA hoy: {ciaDailyCap.sentCount}/{ciaDailyCap.dailyLimit} · {ciaDailyCap.ciaAutonomyMode === 'autonomous' ? 'Autónomo' : 'Asistido'}
            </span>
          {/if}
        </div>
        <p class="main-subtitle">Organiza tus citas de captación, visitas a propiedades y recordatorios de seguimiento.</p>
      </div>

      <div class="agenda-header-actions">
        <button 
          class="btn-copiloto-run"
          class:is-running={isRunningCopiloto}
          on:click={runCopilotoRoutine}
          disabled={isRunningCopiloto}
          title="Analizar leads y bitácora para generar acciones del día (E1–E4)"
        >
          <i class={isRunningCopiloto ? 'fa-solid fa-spinner fa-spin' : 'fa-solid fa-bolt'}></i>
          <span>{isRunningCopiloto ? (copilotoProgressText || 'Analizando...') : 'Copiloto IA'}</span>
        </button>

        <button 
          class="btn-sync-google"
          class:is-syncing={isSyncingGoogle}
          on:click={syncFromGoogle}
          disabled={isSyncingGoogle}
          title="Sincronizar tareas y citas desde Google Tasks y Google Calendar"
        >
          <i class="fa-solid fa-arrows-rotate" class:fa-spin={isSyncingGoogle}></i>
          <span>{isSyncingGoogle ? 'Sincronizando...' : 'Sincronizar Google'}</span>
        </button>

        <button 
          class="btn-toggle-task"
          class:active={showForm}
          on:click={toggleNewTaskForm}
          aria-label="Agregar nueva tarea"
        >
          {#if showForm}
            <i class="fa-solid fa-xmark"></i>
            <span>Cerrar Formulario</span>
          {:else}
            <i class="fa-solid fa-plus"></i>
            <span>Tarea</span>
          {/if}
        </button>
      </div>
    </div>

    {#if copilotoBannerMsg}
      <div class="copiloto-banner glass">
        <span>{copilotoBannerMsg}</span>
        <button type="button" class="btn-dismiss-banner" on:click={() => copilotoBannerMsg = ''} aria-label="Cerrar aviso">✕</button>
      </div>
    {/if}

    <!-- FORMULARIO REDISEÑADO CON GLASS CARD -->
    {#if showForm || $systStatus === "editing"}
      <section class="card-form glass" aria-label="Formulario de Tarea">
        <div class="form-header">
          <div class="form-title-group">
            <div class="form-icon-wrap">
              <i class={$systStatus === "editing" ? "fa-solid fa-pen-to-square" : "fa-solid fa-calendar-plus"}></i>
            </div>
            <div>
              <h3>{$systStatus === "editing" ? "Editar Tarea o Cita" : "Nueva Tarea o Cita"}</h3>
              <p class="form-hint">Ingresa los datos para agendar tu actividad y sincronizarla con tu equipo</p>
            </div>
          </div>
          <button class="btn-close-form" on:click={cancel} title="Cerrar formulario">
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>

        <form on:submit|preventDefault={handleAddTodo} class="form-body">
          <div class="form-grid">
            <!-- Título de la Tarea -->
            <div class="form-group full-width">
              <label for="taskTitle">
                <i class="fa-solid fa-tag"></i>
                <span>Actividad o Cita *</span>
              </label>
              <input
                id="taskTitle"
                type="text"
                class="form-input"
                placeholder="Ej. Visita a Casa en Cumbres con Cliente, Firma de Notaría..."
                bind:value={todo.task}
                required
                autofocus
              />
            </div>

            <!-- Fecha (Click completo para desplegar calendario con estilo iluminado) -->
            <!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
            <div class="form-group full-click-group" on:click={triggerDatePicker} on:keydown={(e) => e.key === 'Enter' && triggerDatePicker()} role="group">
              <label for="taskDate">
                <i class="fa-regular fa-calendar"></i>
                <span>Fecha *</span>
              </label>
              <div class="picker-input-container time-picker-trigger date-picker-trigger" id="taskDateContainer">
                <div class="time-preview-text" class:has-val={!!todo.endTask}>
                  {#if todo.endTask}
                    <span class="time-chip-selected date-chip-selected">
                      <i class="fa-solid fa-calendar-day"></i>
                      {formatDateDisplay(todo.endTask)}
                    </span>
                  {:else}
                    <span class="time-placeholder-text">Toca para seleccionar fecha...</span>
                  {/if}
                </div>
                <div class="picker-addon-icon calendar-btn">
                  <i class="fa-solid fa-calendar-days"></i>
                </div>
                <input
                  id="taskDate"
                  type="date"
                  class="native-date-hidden-overlay"
                  bind:this={dateInputRef}
                  bind:value={todo.endTask}
                  on:click|stopPropagation={handleDateInputClick}
                  required
                />
              </div>
            </div>

            <!-- Hora con Reloj Analógico de Manecillas -->
            <!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
            <div class="form-group full-click-group" on:click={openClockModal} on:keydown={(e) => e.key === 'Enter' && openClockModal()} role="group">
              <label for="taskTimeDisplay">
                <i class="fa-regular fa-clock"></i>
                <span>Hora de la Cita (Reloj)</span>
              </label>
              <div class="picker-input-container time-picker-trigger" id="taskTimeDisplay">
                <div class="time-preview-text" class:has-val={!!todo.timeTask}>
                  {#if todo.timeTask}
                    <span class="time-chip-selected">
                      <i class="fa-solid fa-clock"></i>
                      {formatTimeDisplay(todo.timeTask)}
                    </span>
                  {:else}
                    <span class="time-placeholder-text">Toca para abrir reloj de manecillas...</span>
                  {/if}
                </div>
                <button type="button" class="picker-addon-icon clock-btn" on:click|stopPropagation={openClockModal} aria-label="Abrir reloj de manecillas">
                  <i class="fa-solid fa-clock-rotate-left"></i>
                </button>
              </div>
            </div>

            <!-- Repetición (Tareas periódicas estilo Google Tasks) -->
            <div class="form-group full-width">
              <label for="taskRecurrence">
                <i class="fa-solid fa-arrows-rotate"></i>
                <span>Repetición (Tareas periódicas estilo Google Tasks)</span>
              </label>
              <div class="recurrence-picker-container">
                <!-- Chips Táctiles de 1 Clic (Ultra legibles y sin fallas de contraste) -->
                <div class="recurrence-chips-grid">
                  {#each RECURRENCE_OPTIONS as opt}
                    <button
                      type="button"
                      class="chip-recurrence-btn"
                      class:is-active={todo.recurrence === opt.value}
                      on:click={() => todo.recurrence = opt.value}
                    >
                      {#if opt.value === 'NONE'}
                        <i class="fa-regular fa-circle-xmark"></i>
                      {:else if opt.value === 'DAILY'}
                        <i class="fa-solid fa-arrows-rotate"></i>
                      {:else if opt.value === 'WEEKDAYS'}
                        <i class="fa-solid fa-briefcase"></i>
                      {:else if opt.value === 'WEEKLY'}
                        <i class="fa-solid fa-calendar-week"></i>
                      {:else if opt.value === 'MONTHLY'}
                        <i class="fa-solid fa-calendar-days"></i>
                      {:else}
                        <i class="fa-solid fa-calendar"></i>
                      {/if}
                      <span>{opt.label}</span>
                    </button>
                  {/each}
                </div>

                <!-- Selector desplegable alternativo con contraste reforzado -->
                <div class="recurrence-select-wrap">
                  <select
                    id="taskRecurrence"
                    class="form-input form-select recurrence-select"
                    bind:value={todo.recurrence}
                  >
                    {#each RECURRENCE_OPTIONS as opt}
                      <option value={opt.value}>{opt.label}</option>
                    {/each}
                  </select>
                  <div class="recurrence-icon-hint">
                    <i class={todo.recurrence && todo.recurrence !== 'NONE' ? "fa-solid fa-repeat text-brand-pulse" : "fa-solid fa-repeat"}></i>
                  </div>
                </div>

                {#if todo.recurrence && todo.recurrence !== 'NONE'}
                  <div class="recurrence-status-pill">
                    <i class="fa-solid fa-rotate"></i>
                    <span>Se programará automáticamente el siguiente ciclo ({getRecurrenceLabel(todo.recurrence)}) cada vez que la completes.</span>
                  </div>
                {/if}
              </div>
            </div>

            <!-- Notas -->
            <div class="form-group full-width">
              <label for="taskNotes">
                <i class="fa-regular fa-comment-dots"></i>
                <span>Notas o Detalles adicionales</span>
              </label>
              <textarea
                id="taskNotes"
                class="form-input form-textarea"
                bind:value={todo.notes}
                placeholder="Añade teléfonos de contacto, claves de propiedad, instrucciones de acceso o acuerdos..."
                rows="3"
              ></textarea>
            </div>
          </div>

          <div class="form-actions-row">
            <button type="button" class="btn-secondary-form" on:click={cancel}>
              <i class="fa-solid fa-xmark"></i> Cancelar
            </button>
            <button type="submit" class="btn-primary-form">
              {#if $systStatus === "editing"}
                <i class="fa-solid fa-check"></i> Actualizar Tarea
              {:else}
                <i class="fa-solid fa-floppy-disk"></i> Guardar Tarea
              {/if}
            </button>
          </div>
        </form>
      </section>
    {/if}

    <!-- MODAL RELOJ INTERACTIVO ESTILO MANECILLAS -->
    {#if showClockModal}
      <!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
      <div 
        class="clock-modal-backdrop"
        on:click|self={() => showClockModal = false}
        on:keydown={(e) => e.key === 'Escape' && (showClockModal = false)}
        role="dialog"
        aria-modal="true"
        tabindex="-1"
      >
        <div class="clock-modal-card glass">
          <div class="clock-modal-header">
            <div class="clock-title-group">
              <i class="fa-solid fa-clock"></i>
              <h4>Selector de Hora</h4>
            </div>
            <button class="btn-close-clock" on:click={() => showClockModal = false} aria-label="Cerrar reloj">✕</button>
          </div>

          <!-- Display Digital Grande con Switch AM/PM -->
          <div class="clock-digital-display">
            <div class="time-digits-group">
              <button 
                type="button"
                class="digit-btn" 
                class:active-mode={clockMode === 'hours'}
                on:click={() => clockMode = 'hours'}
                title="Cambiar hora"
              >
                {String(clockHour).padStart(2, '0')}
              </button>
              <span class="colon">:</span>
              <button 
                type="button"
                class="digit-btn" 
                class:active-mode={clockMode === 'minutes'}
                on:click={() => clockMode = 'minutes'}
                title="Cambiar minutos"
              >
                {String(clockMinute).padStart(2, '0')}
              </button>
            </div>

            <div class="period-toggle-group">
              <button 
                type="button"
                class="period-btn" 
                class:selected-period={clockPeriod === 'AM'}
                on:click={() => clockPeriod = 'AM'}
              >
                AM
              </button>
              <button 
                type="button"
                class="period-btn" 
                class:selected-period={clockPeriod === 'PM'}
                on:click={() => clockPeriod = 'PM'}
              >
                PM
              </button>
            </div>
          </div>

          <div class="clock-mode-indicator">
            <span class="mode-badge">
              {clockMode === 'hours' ? '🕒 Selecciona la Hora en la esfera' : '⏱️ Selecciona los Minutos'}
            </span>
          </div>

          <!-- ESFERA ANALÓGICA CON MANECILLAS (SVG EXACTO) -->
          <div class="clock-face-wrapper">
            <svg viewBox="0 0 240 240" class="clock-svg-dial">
              <!-- Fondo de la esfera -->
              <circle cx="120" cy="120" r="114" class="svg-dial-bg" />

              <!-- Manecilla trazada exactamente desde el centro al objetivo -->
              <line x1="120" y1="120" x2={selX} y2={selY} class="svg-hand-line" />

              <!-- Círculo resaltador del número seleccionado (perfectamente concéntrico) -->
              <circle cx={selX} cy={selY} r="17" class="svg-selected-circle" />

              <!-- Centro del reloj -->
              <circle cx="120" cy="120" r="5" class="svg-center-dot" />

              <!-- Números del reloj distribuidos matemáticamente -->
              {#if isHourMode}
                {#each HOURS as h}
                  {@const hRad = (h * 30 - 90) * (Math.PI / 180)}
                  {@const hX = Math.round(120 + 82 * Math.cos(hRad))}
                  {@const hY = Math.round(120 + 82 * Math.sin(hRad))}
                  {@const isSelected = clockHour === h}
                  <!-- svelte-ignore a11y-click-events-have-key-events -->
                  <g class="svg-num-group" on:click={() => selectHour(h)} role="button" tabindex="0">
                    <circle cx={hX} cy={hY} r="18" class="svg-num-hitbox" />
                    <text x={hX} y={hY + 5} text-anchor="middle" class="svg-num-text" class:active-text={isSelected}>
                      {h}
                    </text>
                  </g>
                {/each}
              {:else}
                {#each MINUTES as m}
                  {@const mRad = (m * 6 - 90) * (Math.PI / 180)}
                  {@const mX = Math.round(120 + 82 * Math.cos(mRad))}
                  {@const mY = Math.round(120 + 82 * Math.sin(mRad))}
                  {@const isSelected = clockMinute === m}
                  <!-- svelte-ignore a11y-click-events-have-key-events -->
                  <g class="svg-num-group" on:click={() => selectMinute(m)} role="button" tabindex="0">
                    <circle cx={mX} cy={mY} r="18" class="svg-num-hitbox" />
                    <text x={mX} y={mY + 5} text-anchor="middle" class="svg-num-text" class:active-text={isSelected}>
                      {String(m).padStart(2, '0')}
                    </text>
                  </g>
                {/each}
              {/if}
            </svg>
          </div>

          <!-- Horarios frecuentes -->
          <div class="quick-times-container">
            <span class="quick-title">Horas Rápidas:</span>
            <div class="quick-chips-grid">
              {#each QUICK_TIMES as qt}
                <button type="button" class="chip-time" on:click={() => applyQuickTime(qt)}>
                  {qt.label}
                </button>
              {/each}
            </div>
          </div>

          <!-- Botones de confirmación del reloj -->
          <div class="clock-modal-actions">
            <button type="button" class="btn-clear-time" on:click={clearClockTime}>
              Quitar Hora
            </button>
            <div class="actions-right">
              <button type="button" class="btn-cancel-clock" on:click={() => showClockModal = false}>
                Cancelar
              </button>
              <button type="button" class="btn-confirm-clock" on:click={confirmClockTime}>
                <i class="fa-solid fa-check"></i> Establecer Hora
              </button>
            </div>
          </div>
        </div>
      </div>
    {/if}

    <!-- TABLA DE TAREAS Y CITAS -->
    <div class="agenda-table-section">
      {#if isLoading}
        <div class="loading-state glass">
          <div class="spinner-agenda"></div>
          <p>Cargando agenda de tareas...</p>
        </div>
      {:else if error}
        <div class="error-banner">
          <i class="fa-solid fa-triangle-exclamation"></i>
          <span>{error}</span>
        </div>
      {:else if todos.length === 0}
        <div class="empty-state glass">
          <i class="fa-regular fa-calendar-check empty-icon"></i>
          <h3>No hay tareas en tu agenda</h3>
          <p>Pulsa en <strong>+ Tarea</strong> arriba para programar tu primera cita o pendiente.</p>
          <button class="btn-empty-add" on:click={toggleNewTaskForm}>
            <i class="fa-solid fa-plus"></i> Crear una Tarea Ahora
          </button>
        </div>
      {:else}
        <!-- BARRA DE FILTROS DE ORIGEN Y ESTADO -->
        <div class="agenda-filter-bar">
          <div class="filter-tabs">
            <button
              type="button"
              class="tab-btn tab-my-day"
              class:active={selectedFilter === 'MY_DAY'}
              on:click={() => selectedFilter = 'MY_DAY'}
              title="Ver tareas programadas para hoy y atrasadas"
            >
              <i class="fa-solid fa-sun"></i>
              <span>Mi Día ({myDayPendingCount})</span>
            </button>
            <button
              type="button"
              class="tab-btn"
              class:active={selectedFilter === 'ALL'}
              on:click={() => selectedFilter = 'ALL'}
            >
              <i class="fa-solid fa-list"></i>
              <span>Todas ({allPendingCount})</span>
            </button>
            <button
              type="button"
              class="tab-btn tab-copiloto"
              class:active={selectedFilter === 'COPILOTO'}
              on:click={() => selectedFilter = 'COPILOTO'}
              title="Acciones inteligentes generadas por ATAIR Copiloto"
            >
              <i class="fa-solid fa-bolt"></i>
              <span>Copiloto IA ({copilotoCount})</span>
            </button>
            <button
              type="button"
              class="tab-btn tab-tasks"
              class:active={selectedFilter === 'TASKS'}
              on:click={() => selectedFilter = 'TASKS'}
            >
              <i class="fa-solid fa-list-check"></i>
              <span>Google Tasks ({tasksCount})</span>
            </button>
            <button
              type="button"
              class="tab-btn tab-calendar"
              class:active={selectedFilter === 'CALENDAR'}
              on:click={() => selectedFilter = 'CALENDAR'}
            >
              <i class="fa-solid fa-calendar-day"></i>
              <span>Citas Calendar ({calendarCount})</span>
            </button>
            {#if crmCount > 0}
            <button
              type="button"
              class="tab-btn tab-crm"
              class:active={selectedFilter === 'CRM'}
              on:click={() => selectedFilter = 'CRM'}
            >
              <i class="fa-solid fa-database"></i>
              <span>Locales CRM ({crmCount})</span>
            </button>
            {/if}
          </div>
        </div>

        <!-- LISTA DE TAREAS PENDIENTES (ARRIBA) -->
        {#if pendingTodosList.length === 0}
          <div class="empty-state-card glass">
            {#if selectedFilter === 'MY_DAY'}
              <div class="my-day-celebrate">
                <i class="fa-solid fa-sun celebrate-sun"></i>
                <div class="celebrate-text">
                  <h3>¡Estás al día por hoy!</h3>
                  <p>No tienes tareas pendientes para el día de hoy. Puedes relajarte o programar una nueva tarea.</p>
                </div>
              </div>
            {:else}
              <div class="no-pending-hint">
                <i class="fa-solid fa-check-double"></i>
                <p>No hay tareas pendientes en esta categoría.</p>
              </div>
            {/if}
          </div>
        {:else}
          <div class="table-card glass">
            <div class="table-responsive">
              <table class="agenda-table">
                <thead>
                  <tr>
                    <th class="th-drag" title="Mover verticalmente">Orden</th>
                    <th class="th-status">Estado</th>
                    <th class="th-datetime">Fecha y Hora</th>
                    <th class="th-task">Actividad / Tarea</th>
                    <th class="th-notes">Notas</th>
                    <th class="th-actions">Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {#each pendingTodosList as currentTodo, idx (currentTodo.id)}
                    <tr
                      class="todo-tr"
                      class:is-dragged={draggedTodoId === currentTodo.id}
                      class:is-drag-over={dragOverTodoId === currentTodo.id}
                      draggable="true"
                      on:dragstart={(e) => handleDragStart(e, currentTodo.id)}
                      on:dragover={(e) => handleDragOver(e, currentTodo.id)}
                      on:dragleave={() => handleDragLeave(currentTodo.id)}
                      on:drop={(e) => handleDrop(e, currentTodo.id)}
                      on:dragend={handleDragEnd}
                      on:click={() => toggleActions(currentTodo.id)}
                    >
                      <!-- Columna de Arrastre Vertical y Flechas de Movimiento -->
                      <td class="td-drag" on:click|stopPropagation>
                        <div class="drag-reorder-group">
                          <span class="drag-grip-handle" title="Arrastra para mover verticalmente">
                            <i class="fa-solid fa-grip-vertical"></i>
                          </span>
                          <div class="move-arrows-wrap">
                            <button
                              type="button"
                              class="btn-arrow-move"
                              disabled={idx === 0}
                              on:click={() => moveTodoVertical(currentTodo.id, 'UP')}
                              title="Subir tarea"
                            >
                              <i class="fa-solid fa-chevron-up"></i>
                            </button>
                            <button
                              type="button"
                              class="btn-arrow-move"
                              disabled={idx === pendingTodosList.length - 1}
                              on:click={() => moveTodoVertical(currentTodo.id, 'DOWN')}
                              title="Bajar tarea"
                            >
                              <i class="fa-solid fa-chevron-down"></i>
                            </button>
                          </div>
                        </div>
                      </td>

                      <!-- Checkbox de estado -->
                      <td class="td-status" on:click|stopPropagation={() => handleUpdateTodo(currentTodo)}>
                        <button 
                          class="btn-check-toggle" 
                          title="Marcar como completada"
                        >
                          <i class="fa-regular fa-circle"></i>
                        </button>
                      </td>

                      <!-- Fecha y Hora -->
                      <td class="td-datetime">
                        <!-- svelte-ignore a11y-no-static-element-interactions -->
                        <div
                          class="datetime-pill"
                          class:is-overdue-pill={isOverdue(Number(currentTodo.endTask))}
                          on:mouseenter={(e) => showHoverTooltip(e, currentTodo)}
                          on:mouseleave={hideHoverTooltip}
                        >
                          {#if isOverdue(Number(currentTodo.endTask))}
                            <i class="fa-solid fa-triangle-exclamation text-rose-500"></i>
                          {:else}
                            <i class="fa-regular fa-clock"></i>
                          {/if}
                          <span>{formatDateTime(currentTodo)}</span>
                        </div>
                      </td>

                      <!-- Tarea -->
                      <td class="td-task">
                        <div class="task-title-wrap">
                          {#if currentTodo.source === 'atair_copiloto' || currentTodo.type === 'ATAIR Copiloto'}
                            <span class="badge-source badge-copiloto" title="Acción planificada por ATAIR Copiloto (clic en la fila para expandir)">
                              <i class="fa-solid fa-bolt"></i> {currentTodo.copilotoMeta?.stage || 'IA'}
                            </span>
                            {#if currentTodo.copilotoMeta?.proposedClose}
                              <span class="badge-source badge-proposed-close" title="Respondiste desde móvil — Clic para confirmar cierre">
                                📱 ¿Cerrar?
                              </span>
                            {/if}
                          {:else if currentTodo.googleEventId || currentTodo.type === 'Google Calendar' || currentTodo.source === 'google_calendar'}
                            <span class="badge-source badge-calendar" title="Cita sincronizada de Google Calendar">
                              <i class="fa-solid fa-calendar-day"></i> Cita
                            </span>
                          {:else if currentTodo.googleTaskId || currentTodo.type === 'Google Tasks' || currentTodo.source === 'google_tasks'}
                            <span class="badge-source badge-tasks" title="Tarea sincronizada de Google Tasks">
                              <i class="fa-solid fa-list-check"></i> Tasks
                            </span>
                          {/if}
                          {#if currentTodo.recurrence && currentTodo.recurrence !== 'NONE'}
                            <span class="badge-source badge-recurrence" title="Tarea periódica: {getRecurrenceLabel(currentTodo.recurrence)}">
                              <i class="fa-solid fa-arrows-rotate"></i> {getRecurrenceLabel(currentTodo.recurrence)}
                            </span>
                          {/if}
                          {#if isOverdue(Number(currentTodo.endTask))}
                            <span class="badge-source badge-overdue" title="Tarea con fecha vencida">
                              Atrasada
                            </span>
                          {/if}
                          <!-- svelte-ignore a11y-no-static-element-interactions -->
                          <div
                            class="task-title-text"
                            on:mouseenter={(e) => showHoverTooltip(e, currentTodo)}
                            on:mouseleave={hideHoverTooltip}
                          >
                            {currentTodo.task}
                          </div>
                        </div>
                      </td>

                      <!-- Notas -->
                      <td class="td-notes" class:empty-notes={!currentTodo.notes}>
                        {#if currentTodo.notes}
                          <!-- svelte-ignore a11y-no-static-element-interactions -->
                          <span
                            class="notes-badge"
                            on:mouseenter={(e) => showHoverTooltip(e, currentTodo)}
                            on:mouseleave={hideHoverTooltip}
                          >
                            <i class="fa-regular fa-comment-dots notes-icon"></i>
                            <span>{currentTodo.notes}</span>
                          </span>
                        {:else}
                          <span class="text-muted-empty">—</span>
                        {/if}
                      </td>

                      <!-- Acciones -->
                      <td class="td-actions" on:click|stopPropagation>
                        <div class="actions-group">
                          <button
                            class="action-btn edit-btn"
                            title="Editar tarea"
                            on:click={() => editTodo(currentTodo)}
                          >
                            <i class="fa-regular fa-pen-to-square"></i>
                          </button>
                          <button
                            class="action-btn delete-btn"
                            title="Eliminar tarea"
                            on:click={() => handleDeleteTodo(currentTodo.id)}
                          >
                            <i class="fa-regular fa-trash-can"></i>
                          </button>
                        </div>
                      </td>
                    </tr>
                    {#if expandedCopilotoId === currentTodo.id && (currentTodo.source === 'atair_copiloto' || currentTodo.type === 'ATAIR Copiloto')}
                      <tr class="copiloto-expand-row">
                        <td colspan="6">
                          <CopilotoCardDetails
                            todoItem={currentTodo}
                            on:complete={(e) => { handleUpdateTodo(e.detail); loadCiaDailyCap(); }}
                            on:close={() => expandedCopilotoId = null}
                            on:updated={() => { loadTodos(); loadCiaDailyCap(); }}
                          />
                        </td>
                      </tr>
                    {/if}
                  {/each}
                </tbody>
              </table>
            </div>
          </div>
        {/if}

        <!-- SECCIÓN DE COMPLETADAS (ABAJO - ACORDEÓN COLAPSABLE) -->
        {#if (selectedFilter === 'MY_DAY' ? completedTodosList.length > 0 : completedAllFilteredList.length > 0)}
          <div class="completed-accordion-container">
            <button
              type="button"
              class="completed-accordion-header glass"
              class:is-open={showCompletedAccordion}
              on:click={() => showCompletedAccordion = !showCompletedAccordion}
            >
              <div class="accordion-left">
                <i class={showCompletedAccordion ? "fa-solid fa-chevron-down" : "fa-solid fa-chevron-right"}></i>
                <span class="accordion-title">
                  {selectedFilter === 'MY_DAY' || completedScope === 'TODAY' ? 'Completadas Hoy' : 'Historial Completadas'}
                </span>
                <span class="completed-pill-count">{completedTodosList.length}</span>
              </div>
              <span class="accordion-hint-text">
                {showCompletedAccordion ? 'Ocultar completadas' : 'Mostrar completadas'}
              </span>
            </button>

            {#if showCompletedAccordion}
              {#if selectedFilter !== 'MY_DAY' && completedAllFilteredList.length > completedTodayList.length}
                <div class="completed-scope-bar">
                  <button
                    type="button"
                    class="scope-toggle-btn"
                    class:active={completedScope === 'TODAY'}
                    on:click={() => completedScope = 'TODAY'}
                  >
                    Hoy ({completedTodayList.length})
                  </button>
                  <button
                    type="button"
                    class="scope-toggle-btn"
                    class:active={completedScope === 'ALL'}
                    on:click={() => completedScope = 'ALL'}
                  >
                    Historial ({completedAllFilteredList.length})
                  </button>
                </div>
              {/if}
              {#if completedTodosList.length > 0}
              <div class="table-card glass completed-table-card">
                <div class="table-responsive">
                  <table class="agenda-table completed-agenda-table">
                    <thead>
                      <tr>
                        <th class="th-status">Estado</th>
                        <th class="th-datetime">Fecha y Hora</th>
                        <th class="th-task">Actividad / Tarea</th>
                        <th class="th-notes">Notas</th>
                        <th class="th-actions">Acciones</th>
                      </tr>
                    </thead>
                    <tbody>
                      {#each completedTodosList as currentTodo (currentTodo.id)}
                        <tr
                          class="todo-tr is-completed"
                          on:click={() => toggleActions(currentTodo.id)}
                        >
                          <!-- Checkbox para desmarcar -->
                          <td class="td-status" on:click|stopPropagation={() => handleUpdateTodo(currentTodo)}>
                            <button 
                              class="btn-check-toggle checked" 
                              title="Desmarcar (volver a pendientes)"
                            >
                              <i class="fa-solid fa-circle-check"></i>
                            </button>
                          </td>

                          <!-- Fecha y Hora -->
                          <td class="td-datetime">
                            <!-- svelte-ignore a11y-no-static-element-interactions -->
                            <div
                              class="datetime-pill"
                              on:mouseenter={(e) => showHoverTooltip(e, currentTodo)}
                              on:mouseleave={hideHoverTooltip}
                            >
                              <i class="fa-regular fa-clock"></i>
                              <span>{formatDateTime(currentTodo)}</span>
                            </div>
                          </td>

                          <!-- Tarea -->
                          <td class="td-task">
                            <div class="task-title-wrap">
                              {#if currentTodo.source === 'atair_copiloto' || currentTodo.type === 'ATAIR Copiloto'}
                                <span class="badge-source badge-copiloto">
                                  <i class="fa-solid fa-bolt"></i> {currentTodo.copilotoMeta?.stage || 'IA'}
                                </span>
                              {:else if currentTodo.googleEventId || currentTodo.type === 'Google Calendar' || currentTodo.source === 'google_calendar'}
                                <span class="badge-source badge-calendar" title="Cita sincronizada de Google Calendar">
                                  <i class="fa-solid fa-calendar-day"></i> Cita
                                </span>
                              {:else if currentTodo.googleTaskId || currentTodo.type === 'Google Tasks' || currentTodo.source === 'google_tasks'}
                                <span class="badge-source badge-tasks" title="Tarea sincronizada de Google Tasks">
                                  <i class="fa-solid fa-list-check"></i> Tasks
                                </span>
                              {/if}
                              {#if currentTodo.recurrence && currentTodo.recurrence !== 'NONE'}
                                <span class="badge-source badge-recurrence" title="Tarea periódica: {getRecurrenceLabel(currentTodo.recurrence)}">
                                  <i class="fa-solid fa-arrows-rotate"></i> {getRecurrenceLabel(currentTodo.recurrence)}
                                </span>
                              {/if}
                              <!-- svelte-ignore a11y-no-static-element-interactions -->
                              <div
                                class="task-title-text completed-text"
                                on:mouseenter={(e) => showHoverTooltip(e, currentTodo)}
                                on:mouseleave={hideHoverTooltip}
                              >
                                {currentTodo.task}
                              </div>
                            </div>
                          </td>

                          <!-- Notas -->
                          <td class="td-notes" class:empty-notes={!currentTodo.notes}>
                            {#if currentTodo.notes}
                              <!-- svelte-ignore a11y-no-static-element-interactions -->
                              <span
                                class="notes-badge"
                                on:mouseenter={(e) => showHoverTooltip(e, currentTodo)}
                                on:mouseleave={hideHoverTooltip}
                              >
                                <i class="fa-regular fa-comment-dots notes-icon"></i>
                                <span>{currentTodo.notes}</span>
                              </span>
                            {:else}
                              <span class="text-muted-empty">—</span>
                            {/if}
                          </td>

                          <!-- Acciones -->
                          <td class="td-actions" on:click|stopPropagation>
                            <div class="actions-group">
                              <button
                                class="action-btn edit-btn"
                                title="Editar tarea"
                                on:click={() => editTodo(currentTodo)}
                              >
                                <i class="fa-regular fa-pen-to-square"></i>
                              </button>
                              <button
                                class="action-btn delete-btn"
                                title="Eliminar tarea permanentemente"
                                on:click={() => handleDeleteTodo(currentTodo.id)}
                              >
                                <i class="fa-regular fa-trash-can"></i>
                              </button>
                            </div>
                          </td>
                        </tr>
                        {#if expandedCopilotoId === currentTodo.id && (currentTodo.source === 'atair_copiloto' || currentTodo.type === 'ATAIR Copiloto')}
                          <tr class="copiloto-expand-row">
                            <td colspan="5">
                              <CopilotoCardDetails
                                todoItem={currentTodo}
                                on:complete={(e) => { handleUpdateTodo(e.detail); loadCiaDailyCap(); }}
                                on:close={() => expandedCopilotoId = null}
                                on:updated={() => { loadTodos(); loadCiaDailyCap(); }}
                              />
                            </td>
                          </tr>
                        {/if}
                      {/each}
                    </tbody>
                  </table>
                </div>
              </div>
              {/if}
            {/if}
          </div>
        {/if}
      {/if}
    </div>

  </div>
</div>

{#if hoverTooltip.visible}
  <div
    class="agenda-hover-tooltip"
    class:place-top={hoverTooltip.placement === 'top'}
    style="left: {hoverTooltip.x}px; top: {hoverTooltip.y}px;"
    role="tooltip"
  >
    {#if hoverTooltip.dateLabel}
      <div class="tooltip-date">{hoverTooltip.dateLabel}</div>
    {/if}
    <div class="tooltip-title">{hoverTooltip.title}</div>
    {#if hoverTooltip.notes}
      <div class="tooltip-notes">{hoverTooltip.notes}</div>
    {/if}
  </div>
{/if}

<style>
  /* ===== CONTENEDOR GENERAL ===== */
  .agenda-page-container {
    max-width: 1200px;
    margin: 0 auto;
    padding: 1.5rem 1.25rem 4rem;
    font-family: 'Poppins', sans-serif;
    color: var(--color, #18181b);
  }

  .agenda-main-card {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
    width: 100%;
  }

  /* ===== ENCABEZADO Y BOTÓN + TAREA ===== */
  .agenda-header-row {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 1rem;
    flex-wrap: wrap;
  }

  .header-left {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .header-badge-tag {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.25rem 0.75rem;
    background: rgba(99, 102, 241, 0.12);
    border: 1px solid rgba(99, 102, 241, 0.28);
    border-radius: 99px;
    font-size: 0.72rem;
    font-weight: 700;
    color: var(--brand, #4f46e5);
    letter-spacing: 0.04em;
    text-transform: uppercase;
    width: fit-content;
  }

  :global([data-theme="dark"]) .header-badge-tag {
    color: #a5b4fc;
    background: rgba(99, 102, 241, 0.18);
    border-color: rgba(99, 102, 241, 0.35);
  }

  .title-with-count {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }

  .main-title {
    font-size: 1.85rem;
    font-weight: 800;
    margin: 0;
    color: var(--title-heading, var(--color, #18181b));
    letter-spacing: -0.02em;
  }

  .todos-count-pill {
    background: rgba(99, 102, 241, 0.1);
    color: var(--brand, #4f46e5);
    border: 1px solid rgba(99, 102, 241, 0.25);
    padding: 0.2rem 0.65rem;
    border-radius: 99px;
    font-size: 0.75rem;
    font-weight: 600;
  }

  :global([data-theme="dark"]) .todos-count-pill {
    color: #c7d2fe;
    background: rgba(99, 102, 241, 0.2);
  }

  .completed-today-pill {
    background: rgba(16, 185, 129, 0.12);
    color: #059669;
    border: 1px solid rgba(16, 185, 129, 0.28);
    padding: 0.2rem 0.65rem;
    border-radius: 99px;
    font-size: 0.75rem;
    font-weight: 700;
  }

  :global([data-theme="dark"]) .completed-today-pill {
    background: rgba(16, 185, 129, 0.2);
    color: #34d399;
  }

  .cia-cap-pill {
    background: rgba(14, 165, 233, 0.12);
    color: #0369a1;
    border: 1px solid rgba(14, 165, 233, 0.3);
    padding: 0.2rem 0.65rem;
    border-radius: 99px;
    font-size: 0.74rem;
    font-weight: 700;
  }

  .cia-cap-pill.cap-warn {
    background: rgba(245, 158, 11, 0.14);
    color: #b45309;
    border-color: rgba(245, 158, 11, 0.35);
  }

  .cia-cap-pill.cap-full {
    background: rgba(239, 68, 68, 0.14);
    color: #b91c1c;
    border-color: rgba(239, 68, 68, 0.35);
  }

  :global([data-theme="dark"]) .cia-cap-pill {
    color: #7dd3fc;
  }

  :global([data-theme="dark"]) .cia-cap-pill.cap-warn {
    color: #fcd34d;
  }

  :global([data-theme="dark"]) .cia-cap-pill.cap-full {
    color: #fca5a5;
  }

  .main-subtitle {
    color: var(--text-muted, #64748b);
    font-size: 0.88rem;
    margin: 0;
    max-width: 600px;
  }

  /* BOTONES DE CABECERA */
  .agenda-header-actions {
    display: inline-flex;
    align-items: center;
    gap: 0.75rem;
    flex-wrap: wrap;
  }

  .btn-sync-google {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.65rem 1.15rem;
    background: var(--surface-card, #ffffff);
    color: var(--brand, #4f46e5);
    border: 1px solid rgba(99, 102, 241, 0.35);
    border-radius: 10px;
    font-family: 'Poppins', sans-serif;
    font-size: 0.88rem;
    font-weight: 600;
    cursor: pointer;
    box-shadow: 0 2px 8px rgba(99, 102, 241, 0.1);
    transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
  }

  :global([data-theme="dark"]) .btn-sync-google {
    background: rgba(99, 102, 241, 0.12);
    color: #c7d2fe;
    border-color: rgba(99, 102, 241, 0.35);
  }

  .btn-sync-google:hover:not(:disabled) {
    transform: translateY(-1px);
    background: rgba(99, 102, 241, 0.14);
    border-color: var(--brand, #4f46e5);
  }

  .btn-sync-google:disabled {
    opacity: 0.75;
    cursor: wait;
  }

  .btn-copiloto-run {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.65rem 1.2rem;
    background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
    color: #0f172a;
    border: none;
    border-radius: 10px;
    font-family: 'Poppins', sans-serif;
    font-size: 0.88rem;
    font-weight: 700;
    cursor: pointer;
    box-shadow: 0 4px 14px rgba(245, 158, 11, 0.35);
    transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
  }

  .btn-copiloto-run:hover:not(:disabled) {
    transform: translateY(-1px);
    box-shadow: 0 6px 20px rgba(245, 158, 11, 0.45);
  }

  .btn-copiloto-run:disabled {
    opacity: 0.8;
    cursor: wait;
  }

  .copiloto-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.75rem 1.1rem;
    border-color: rgba(245, 158, 11, 0.45);
    font-size: 0.88rem;
    font-weight: 600;
  }

  .btn-dismiss-banner {
    background: transparent;
    border: none;
    color: inherit;
    cursor: pointer;
    font-size: 0.95rem;
    opacity: 0.75;
  }

  /* BOTÓN + TAREA */
  .btn-toggle-task {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.65rem 1.35rem;
    background: linear-gradient(135deg, #6366f1 0%, #4f46e5 100%);
    color: #ffffff;
    border: none;
    border-radius: 10px;
    font-family: 'Poppins', sans-serif;
    font-size: 0.9rem;
    font-weight: 600;
    cursor: pointer;
    box-shadow: 0 4px 14px rgba(79, 70, 229, 0.35);
    transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
  }

  .btn-toggle-task:hover {
    transform: translateY(-2px);
    box-shadow: 0 6px 20px rgba(79, 70, 229, 0.45);
    background: linear-gradient(135deg, #4f46e5 0%, #4338ca 100%);
  }

  .btn-toggle-task.active {
    background: #64748b;
    box-shadow: 0 4px 12px rgba(100, 116, 139, 0.25);
  }

  .btn-toggle-task.active:hover {
    background: #475569;
  }

  /* ===== GLASS CARDS ===== */
  .glass {
    background: var(--surface-card, #ffffff);
    border: 1px solid var(--border, #e4e4e7);
    border-radius: var(--radius-xl, 16px);
    box-shadow: var(--card-shadow, 0 4px 20px rgba(0, 0, 0, 0.05));
    transition: all 0.2s ease;
  }

  :global([data-theme="dark"]) .glass {
    background: #181c24;
    backdrop-filter: blur(16px);
    border: 2px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.45);
  }

  /* ===== FORMULARIO REDISEÑADO ===== */
  .card-form {
    padding: 1.5rem 1.75rem;
    border: 1px solid rgba(99, 102, 241, 0.3);
    box-shadow: 0 8px 24px rgba(99, 102, 241, 0.08);
    animation: fadeInSlide 0.25s cubic-bezier(0.16, 1, 0.3, 1);
  }

  @keyframes fadeInSlide {
    from {
      opacity: 0;
      transform: translateY(-10px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  .form-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    padding-bottom: 1.1rem;
    margin-bottom: 1.25rem;
    border-bottom: 1px solid var(--border, #e2e8f0);
  }

  :global([data-theme="dark"]) .form-header {
    border-bottom-color: rgba(255, 255, 255, 0.08);
  }

  .form-title-group {
    display: flex;
    align-items: center;
    gap: 0.85rem;
  }

  .form-icon-wrap {
    width: 42px;
    height: 42px;
    border-radius: 10px;
    background: rgba(99, 102, 241, 0.12);
    color: var(--brand, #6366f1);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 1.2rem;
  }

  .form-title-group h3 {
    font-size: 1.15rem;
    font-weight: 700;
    margin: 0 0 0.15rem;
    color: var(--title-heading, var(--color, #18181b));
  }

  .form-hint {
    font-size: 0.78rem;
    color: var(--text-muted, #64748b);
    margin: 0;
  }

  .btn-close-form {
    background: transparent;
    border: none;
    font-size: 1.1rem;
    color: var(--text-muted, #94a3b8);
    cursor: pointer;
    padding: 0.35rem;
    border-radius: 6px;
    transition: all 0.15s ease;
  }

  .btn-close-form:hover {
    color: #ef4444;
    background: rgba(239, 68, 68, 0.1);
  }

  .form-grid {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 1.15rem;
    margin-bottom: 1.35rem;
  }

  .form-group {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
  }

  .form-group.full-width {
    grid-column: span 2;
  }

  .form-group label {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--color, #334155);
  }

  :global([data-theme="dark"]) .form-group label {
    color: #cbd5e1;
  }

  .form-group label i {
    color: var(--brand, #6366f1);
    font-size: 0.85rem;
  }

  .form-input {
    width: 100%;
    padding: 0.7rem 0.9rem;
    border-radius: 8px;
    border: 1px solid var(--border, #cbd5e1);
    background: var(--surface-input, #ffffff);
    color: var(--color, #18181b);
    font-family: 'Poppins', sans-serif;
    font-size: 0.88rem;
    box-sizing: border-box;
    transition: border-color 0.2s ease, box-shadow 0.2s ease;
  }

  :global([data-theme="dark"]) .form-input {
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.12);
    color: #f8fafc;
  }

  .form-input:focus {
    outline: none;
    border-color: var(--brand, #6366f1);
    box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.15);
  }

  .form-textarea {
    min-height: 85px;
    resize: vertical;
    line-height: 1.45;
  }

  .time-input-wrap {
    width: 100%;
  }

  .form-actions-row {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: 0.75rem;
    padding-top: 1rem;
    border-top: 1px solid var(--border, #f1f5f9);
  }

  :global([data-theme="dark"]) .form-actions-row {
    border-top-color: rgba(255, 255, 255, 0.06);
  }

  .btn-secondary-form {
    padding: 0.6rem 1.15rem;
    border-radius: 8px;
    border: 1px solid var(--border, #cbd5e1);
    background: transparent;
    color: var(--text-muted, #64748b);
    font-family: 'Poppins', sans-serif;
    font-size: 0.86rem;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    transition: all 0.15s ease;
  }

  .btn-secondary-form:hover {
    background: rgba(0, 0, 0, 0.04);
    color: var(--color, #0f172a);
  }

  :global([data-theme="dark"]) .btn-secondary-form:hover {
    background: rgba(255, 255, 255, 0.06);
    color: #f8fafc;
  }

  .btn-primary-form {
    padding: 0.6rem 1.4rem;
    border-radius: 8px;
    border: none;
    background: linear-gradient(135deg, #6366f1 0%, #4f46e5 100%);
    color: #ffffff;
    font-family: 'Poppins', sans-serif;
    font-size: 0.86rem;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    box-shadow: 0 4px 12px rgba(79, 70, 229, 0.25);
    transition: all 0.2s ease;
  }

  .btn-primary-form:hover {
    background: linear-gradient(135deg, #4f46e5 0%, #4338ca 100%);
    box-shadow: 0 6px 16px rgba(79, 70, 229, 0.35);
    transform: translateY(-1px);
  }

  /* ===== TABLA DE TAREAS ===== */
  .table-card {
    padding: 0.5rem;
    overflow: hidden;
  }

  .table-responsive {
    width: 100%;
    overflow-x: hidden;
  }

  .agenda-table {
    width: 100%;
    table-layout: fixed;
    border-collapse: collapse;
    text-align: left;
    font-size: 0.88rem;
  }

  .agenda-table thead {
    background: rgba(0, 0, 0, 0.02);
    border-bottom: 1px solid var(--border, #e2e8f0);
  }

  :global([data-theme="dark"]) .agenda-table thead {
    background: rgba(255, 255, 255, 0.02);
    border-bottom-color: rgba(255, 255, 255, 0.08);
  }

  .agenda-table th {
    padding: 0.75rem 0.65rem;
    font-size: 0.74rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted, #64748b);
    white-space: nowrap;
    box-sizing: border-box;
  }

  .agenda-table td {
    padding: 0.75rem 0.65rem;
    border-bottom: 1px solid var(--border, #f1f5f9);
    vertical-align: middle;
    box-sizing: border-box;
  }

  :global([data-theme="dark"]) .agenda-table td {
    border-bottom-color: rgba(255, 255, 255, 0.05);
  }

  .todo-tr {
    transition: background-color 0.15s ease;
    cursor: pointer;
  }

  .todo-tr:hover {
    background-color: rgba(99, 102, 241, 0.04);
  }

  :global([data-theme="dark"]) .todo-tr:hover {
    background-color: rgba(255, 255, 255, 0.03);
  }

  .todo-tr.is-completed {
    opacity: 0.65;
  }

  /* COLUMNA Y CONTROLES DE ARRASTRE VERTICAL */
  .th-drag, .td-drag {
    width: 44px;
    text-align: center;
    padding: 0.5rem 0.2rem !important;
  }

  .drag-reorder-group {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.2rem;
    user-select: none;
  }

  .drag-grip-handle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-muted, #94a3b8);
    cursor: grab;
    padding: 0.25rem;
    border-radius: 4px;
    transition: all 0.15s ease;
  }

  .drag-grip-handle:hover {
    color: var(--brand, #6366f1);
    background: rgba(99, 102, 241, 0.1);
  }

  .drag-grip-handle:active {
    cursor: grabbing;
  }

  .move-arrows-wrap {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .btn-arrow-move {
    background: transparent;
    border: none;
    color: var(--text-muted, #94a3b8);
    cursor: pointer;
    padding: 2px 4px;
    line-height: 1;
    font-size: 0.62rem;
    border-radius: 3px;
    transition: all 0.15s ease;
  }

  .btn-arrow-move:hover:not(:disabled) {
    background: rgba(99, 102, 241, 0.15);
    color: var(--brand, #6366f1);
  }

  .btn-arrow-move:disabled {
    opacity: 0.2;
    cursor: not-allowed;
  }

  /* ESTADOS DRAG AND DROP */
  .todo-tr.is-dragged {
    opacity: 0.35;
    background: rgba(99, 102, 241, 0.08) !important;
  }

  .todo-tr.is-drag-over {
    border-top: 3px solid #6366f1 !important;
    background: rgba(99, 102, 241, 0.06) !important;
  }

  .th-status, .td-status {
    width: 44px;
    text-align: center;
    padding: 0.5rem 0.2rem !important;
  }

  .btn-check-toggle {
    background: transparent;
    border: none;
    font-size: 1.25rem;
    color: var(--text-muted, #94a3b8);
    cursor: pointer;
    transition: all 0.15s ease;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .btn-check-toggle:hover {
    color: var(--brand, #6366f1);
    transform: scale(1.1);
  }

  .btn-check-toggle.checked {
    color: #10b981;
  }

  .th-datetime, .td-datetime {
    width: 145px;
    padding: 0.75rem 0.5rem !important;
    white-space: nowrap;
  }

  .datetime-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.76rem;
    font-weight: 600;
    color: var(--text-muted, #475569);
    background: rgba(0, 0, 0, 0.04);
    padding: 0.2rem 0.55rem;
    border-radius: 6px;
    white-space: nowrap;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  :global([data-theme="dark"]) .datetime-pill {
    background: rgba(255, 255, 255, 0.06);
    color: #cbd5e1;
  }

  .datetime-pill i {
    color: var(--brand, #6366f1);
  }

  .th-task, .td-task {
    width: auto;
    padding: 0.75rem 0.65rem !important;
    overflow: hidden;
  }

  .task-title-wrap {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    width: 100%;
    min-width: 0;
    overflow: hidden;
  }

  .badge-source {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    font-size: 0.68rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    padding: 0.15rem 0.5rem;
    border-radius: 6px;
    white-space: nowrap;
    user-select: none;
  }

  .badge-calendar {
    background: rgba(147, 51, 234, 0.12);
    color: #9333ea;
    border: 1px solid rgba(147, 51, 234, 0.28);
  }

  :global([data-theme="dark"]) .badge-calendar {
    background: rgba(168, 85, 247, 0.18);
    color: #c084fc;
    border-color: rgba(168, 85, 247, 0.35);
  }

  .badge-tasks {
    background: rgba(16, 185, 129, 0.12);
    color: #059669;
    border: 1px solid rgba(16, 185, 129, 0.28);
  }

  :global([data-theme="dark"]) .badge-tasks {
    background: rgba(16, 185, 129, 0.18);
    color: #34d399;
    border-color: rgba(16, 185, 129, 0.35);
  }

  .task-title-text {
    font-weight: 600;
    color: var(--color, #0f172a);
    line-height: 1.4;
    flex: 1 1 auto;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .badge-copiloto {
    background: rgba(245, 158, 11, 0.16);
    color: #b45309;
    border: 1px solid rgba(245, 158, 11, 0.4);
  }

  :global([data-theme="dark"]) .badge-copiloto {
    background: rgba(245, 158, 11, 0.2);
    color: #fcd34d;
  }

  .badge-proposed-close {
    background: rgba(16, 185, 129, 0.18);
    color: #059669;
    border: 1px solid rgba(16, 185, 129, 0.45);
  }

  :global([data-theme="dark"]) .badge-proposed-close {
    color: #6ee7b7;
  }

  .copiloto-expand-row td {
    padding: 0.25rem 0.5rem 0.75rem !important;
    background: transparent !important;
    max-width: 100%;
    box-sizing: border-box;
  }

  .task-title-text.completed-text {
    text-decoration: line-through;
    color: var(--text-muted, #94a3b8);
  }

  .th-notes, .td-notes {
    width: 26%;
    max-width: 260px;
    padding: 0.75rem 0.5rem !important;
    overflow: hidden;
  }

  .notes-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    width: 100%;
    max-width: 100%;
    min-width: 0;
    box-sizing: border-box;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    line-height: 1.45;
    font-size: 0.8rem;
    color: var(--text-muted, #64748b);
    background: rgba(0, 0, 0, 0.035);
    padding: 0.3rem 0.65rem;
    border-radius: 6px;
  }

  :global([data-theme="dark"]) .notes-badge {
    background: rgba(255, 255, 255, 0.05);
    color: #94a3b8;
  }

  .notes-icon {
    font-size: 0.82rem;
    color: var(--brand, #6366f1);
    margin-top: 0.15rem;
    flex-shrink: 0;
  }

  .text-muted-empty {
    color: var(--text-muted, #94a3b8);
  }

  .th-actions, .td-actions {
    width: 86px;
    text-align: right;
    padding: 0.75rem 0.5rem !important;
  }

  .actions-group {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
  }

  /* ===== ESTADOS DE CARGA Y VACÍO ===== */
  .loading-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 3rem;
    gap: 1rem;
    color: var(--text-muted, #64748b);
  }

  .spinner-agenda {
    width: 36px;
    height: 36px;
    border: 3px solid rgba(99, 102, 241, 0.2);
    border-top-color: var(--brand, #6366f1);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  .empty-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 3.5rem 1.5rem;
    gap: 0.75rem;
  }

  .empty-icon {
    font-size: 3rem;
    color: var(--brand, #6366f1);
    opacity: 0.5;
    margin-bottom: 0.5rem;
  }

  .empty-state h3 {
    margin: 0;
    font-size: 1.15rem;
    font-weight: 700;
  }

  .empty-state p {
    margin: 0;
    font-size: 0.88rem;
    color: var(--text-muted, #64748b);
    max-width: 400px;
  }

  .btn-empty-add {
    margin-top: 0.75rem;
    padding: 0.6rem 1.25rem;
    background: linear-gradient(135deg, #6366f1 0%, #4f46e5 100%);
    color: white;
    border: none;
    border-radius: 8px;
    font-family: 'Poppins', sans-serif;
    font-weight: 600;
    font-size: 0.85rem;
    cursor: pointer;
    box-shadow: 0 4px 12px rgba(79, 70, 229, 0.3);
  }

  .error-banner {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 1rem 1.25rem;
    border-radius: 10px;
    background: #fef2f2;
    border: 1px solid #fecaca;
    color: #dc2626;
    font-size: 0.88rem;
  }

  :global([data-theme="dark"]) .error-banner {
    background: rgba(239, 68, 68, 0.1);
    border-color: rgba(239, 68, 68, 0.25);
    color: #fca5a5;
  }

  /* ===== CUSTOM PICKERS (CLICK EN TODO EL INPUT) ===== */
  .full-click-group {
    cursor: pointer;
  }

  .picker-input-container {
    position: relative;
    display: flex;
    align-items: center;
    width: 100%;
    cursor: pointer;
  }

  .date-picker-trigger {
    position: relative;
    cursor: pointer;
  }

  .native-date-hidden-overlay {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    cursor: pointer;
    z-index: 2;
    color-scheme: light;
  }

  :global([data-theme="dark"]) .native-date-hidden-overlay {
    color-scheme: dark !important;
  }

  .native-date-hidden-overlay::-webkit-calendar-picker-indicator {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    cursor: pointer;
  }

  .picker-addon-icon {
    position: absolute;
    right: 0.85rem;
    color: var(--brand, #6366f1);
    font-size: 1.1rem;
    pointer-events: none;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .picker-addon-icon.clock-btn {
    pointer-events: auto;
    background: transparent;
    border: none;
    cursor: pointer;
    padding: 0.2rem;
    transition: transform 0.15s ease;
  }

  .picker-addon-icon.clock-btn:hover {
    transform: scale(1.15);
  }

  .time-picker-trigger {
    width: 100%;
    padding: 0.7rem 0.9rem;
    border-radius: 8px;
    border: 1px solid var(--border, #cbd5e1);
    background: var(--surface-input, #ffffff);
    color: var(--color, #18181b);
    font-family: 'Poppins', sans-serif;
    font-size: 0.88rem;
    box-sizing: border-box;
    display: flex;
    justify-content: space-between;
    align-items: center;
    min-height: 42px;
    transition: border-color 0.2s ease, box-shadow 0.2s ease;
  }

  :global([data-theme="dark"]) .time-picker-trigger {
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.12);
    color: #f8fafc;
  }

  .time-picker-trigger:hover, .time-picker-trigger:focus-within {
    border-color: var(--brand, #6366f1);
    box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.15);
  }

  .time-preview-text {
    flex: 1;
    display: flex;
    align-items: center;
  }

  .time-placeholder-text {
    color: var(--text-muted, #94a3b8);
    font-size: 0.85rem;
  }

  .time-chip-selected {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    background: rgba(99, 102, 241, 0.12);
    color: var(--brand, #4f46e5);
    padding: 0.2rem 0.6rem;
    border-radius: 6px;
    font-weight: 700;
    font-size: 0.85rem;
  }

  :global([data-theme="dark"]) .time-chip-selected {
    background: rgba(99, 102, 241, 0.25);
    color: #c7d2fe;
  }

  /* ===== MODAL DE RELOJ ANALÓGICO CON MANECILLAS ===== */
  .clock-modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.7);
    backdrop-filter: blur(8px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 9999;
    padding: 1rem;
    animation: fadeInModal 0.2s ease-out;
  }

  @keyframes fadeInModal {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  .clock-modal-card {
    width: 100%;
    max-width: 360px;
    padding: 1.5rem;
    border-radius: 20px;
    background: var(--surface-card, #ffffff);
    border: 1px solid rgba(99, 102, 241, 0.3);
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.3);
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    animation: scaleInClock 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  }

  @keyframes scaleInClock {
    from { transform: scale(0.92); opacity: 0; }
    to { transform: scale(1); opacity: 1; }
  }

  .clock-modal-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-bottom: 1px solid var(--border, #f1f5f9);
    padding-bottom: 0.75rem;
  }

  :global([data-theme="dark"]) .clock-modal-header {
    border-bottom-color: rgba(255, 255, 255, 0.08);
  }

  .clock-title-group {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    color: var(--brand, #6366f1);
  }

  .clock-title-group h4 {
    margin: 0;
    font-size: 1.05rem;
    font-weight: 700;
    color: var(--title-heading, var(--color, #18181b));
  }

  .btn-close-clock {
    background: transparent;
    border: none;
    font-size: 1.1rem;
    color: var(--text-muted, #94a3b8);
    cursor: pointer;
    padding: 0.2rem;
  }

  .btn-close-clock:hover {
    color: #ef4444;
  }

  /* DISPLAY DIGITAL & AM/PM */
  .clock-digital-display {
    display: flex;
    justify-content: space-between;
    align-items: center;
    background: rgba(99, 102, 241, 0.08);
    border-radius: 12px;
    padding: 0.75rem 1rem;
    border: 1px solid rgba(99, 102, 241, 0.2);
  }

  :global([data-theme="dark"]) .clock-digital-display {
    background: rgba(99, 102, 241, 0.15);
  }

  .time-digits-group {
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }

  .digit-btn {
    background: transparent;
    border: 2px solid transparent;
    border-radius: 8px;
    font-size: 1.9rem;
    font-weight: 800;
    font-family: 'Poppins', sans-serif;
    color: var(--color, #1e293b);
    padding: 0.1rem 0.5rem;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  :global([data-theme="dark"]) .digit-btn {
    color: #f8fafc;
  }

  .digit-btn.active-mode {
    background: #6366f1;
    color: #ffffff;
    box-shadow: 0 4px 12px rgba(99, 102, 241, 0.35);
  }

  .colon {
    font-size: 1.8rem;
    font-weight: 800;
    color: var(--brand, #6366f1);
  }

  .period-toggle-group {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    background: rgba(0, 0, 0, 0.05);
    padding: 0.2rem;
    border-radius: 8px;
  }

  :global([data-theme="dark"]) .period-toggle-group {
    background: rgba(255, 255, 255, 0.05);
  }

  .period-btn {
    background: transparent;
    border: none;
    font-family: 'Poppins', sans-serif;
    font-size: 0.78rem;
    font-weight: 700;
    color: var(--text-muted, #64748b);
    padding: 0.25rem 0.6rem;
    border-radius: 6px;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .period-btn.selected-period {
    background: #6366f1;
    color: #ffffff;
    box-shadow: 0 2px 6px rgba(99, 102, 241, 0.3);
  }

  .clock-mode-indicator {
    text-align: center;
  }

  .mode-badge {
    font-size: 0.76rem;
    font-weight: 600;
    color: var(--brand, #4f46e5);
    background: rgba(99, 102, 241, 0.1);
    padding: 0.25rem 0.75rem;
    border-radius: 99px;
    display: inline-block;
  }

  :global([data-theme="dark"]) .mode-badge {
    color: #c7d2fe;
    background: rgba(99, 102, 241, 0.2);
  }

  /* ESFERA DEL RELOJ (CLOCK SVG DIAL) */
  .clock-face-wrapper {
    display: flex;
    justify-content: center;
    align-items: center;
    padding: 0.5rem 0;
  }

  .clock-svg-dial {
    width: 248px;
    height: 248px;
    user-select: none;
    overflow: visible;
  }

  .svg-dial-bg {
    fill: var(--surface-card, #f8fafc);
    stroke: var(--border, #e2e8f0);
    stroke-width: 2px;
  }

  :global([data-theme="dark"]) .svg-dial-bg {
    fill: #141419;
    stroke: rgba(255, 255, 255, 0.12);
  }

  .svg-hand-line {
    stroke: #6366f1;
    stroke-width: 2.5px;
    stroke-linecap: round;
    transition: all 0.2s cubic-bezier(0.34, 1.56, 0.64, 1);
  }

  .svg-selected-circle {
    fill: #6366f1;
    filter: drop-shadow(0 0 8px rgba(99, 102, 241, 0.6));
    transition: cx 0.2s cubic-bezier(0.34, 1.56, 0.64, 1), cy 0.2s cubic-bezier(0.34, 1.56, 0.64, 1);
  }

  .svg-center-dot {
    fill: #6366f1;
    stroke: #ffffff;
    stroke-width: 2px;
  }

  :global([data-theme="dark"]) .svg-center-dot {
    stroke: #18181b;
  }

  .svg-num-group {
    cursor: pointer;
  }

  .svg-num-hitbox {
    fill: transparent;
    cursor: pointer;
  }

  .svg-num-hitbox:hover {
    fill: rgba(99, 102, 241, 0.15);
  }

  .svg-num-text {
    font-family: 'Poppins', sans-serif;
    font-size: 0.88rem;
    font-weight: 600;
    fill: var(--color, #334155);
    pointer-events: none;
    transition: fill 0.15s ease;
  }

  :global([data-theme="dark"]) .svg-num-text {
    fill: #cbd5e1;
  }

  .svg-num-text.active-text {
    fill: #ffffff !important;
    font-weight: 800;
  }

  /* CHIPS DE TIEMPOS RÁPIDOS */
  .quick-times-container {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .quick-title {
    font-size: 0.74rem;
    font-weight: 700;
    text-transform: uppercase;
    color: var(--text-muted, #64748b);
  }

  .quick-chips-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }

  .chip-time {
    background: rgba(0, 0, 0, 0.04);
    border: 1px solid var(--border, #e2e8f0);
    color: var(--text-muted, #475569);
    font-family: 'Poppins', sans-serif;
    font-size: 0.75rem;
    font-weight: 600;
    padding: 0.2rem 0.5rem;
    border-radius: 6px;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  :global([data-theme="dark"]) .chip-time {
    background: rgba(255, 255, 255, 0.06);
    border-color: rgba(255, 255, 255, 0.1);
    color: #cbd5e1;
  }

  .chip-time:hover {
    background: #6366f1;
    border-color: #6366f1;
    color: #ffffff;
  }

  /* BOTONES MODAL RELOJ */
  .clock-modal-actions {
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-top: 1px solid var(--border, #f1f5f9);
    padding-top: 0.75rem;
  }

  :global([data-theme="dark"]) .clock-modal-actions {
    border-top-color: rgba(255, 255, 255, 0.08);
  }

  .btn-clear-time {
    background: transparent;
    border: none;
    color: #ef4444;
    font-family: 'Poppins', sans-serif;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
    padding: 0.4rem 0.6rem;
    border-radius: 6px;
  }

  .btn-clear-time:hover {
    background: rgba(239, 68, 68, 0.1);
  }

  .actions-right {
    display: flex;
    gap: 0.5rem;
  }

  .btn-cancel-clock {
    background: transparent;
    border: 1px solid var(--border, #cbd5e1);
    color: var(--text-muted, #64748b);
    font-family: 'Poppins', sans-serif;
    font-size: 0.82rem;
    font-weight: 600;
    padding: 0.45rem 0.85rem;
    border-radius: 8px;
    cursor: pointer;
  }

  .btn-confirm-clock {
    background: linear-gradient(135deg, #6366f1 0%, #4f46e5 100%);
    border: none;
    color: #ffffff;
    font-family: 'Poppins', sans-serif;
    font-size: 0.82rem;
    font-weight: 600;
    padding: 0.45rem 1rem;
    border-radius: 8px;
    cursor: pointer;
    box-shadow: 0 4px 10px rgba(99, 102, 241, 0.3);
  }

  .btn-confirm-clock:hover {
    background: linear-gradient(135deg, #4f46e5 0%, #4338ca 100%);
  }

  /* ===== RESPONSIVE ===== */
  @media (max-width: 860px) {
    .agenda-page-container {
      padding: 1rem 0.75rem 3rem;
    }

    .agenda-header-row {
      flex-direction: column;
      align-items: stretch;
      gap: 1rem;
    }

    .agenda-header-actions {
      display: flex;
      flex-direction: column;
      width: 100%;
      gap: 0.65rem;
    }

    .btn-sync-google,
    .btn-toggle-task {
      justify-content: center;
      width: 100%;
    }

    .form-grid {
      grid-template-columns: 1fr;
    }

    .form-group.full-width {
      grid-column: span 1;
    }

    .card-form {
      padding: 1.25rem 1rem;
    }

    /* Transformación de tabla a Tarjetas Responsivas para pantallas pequeñas */
    .table-card {
      background: transparent !important;
      border: none !important;
      box-shadow: none !important;
      padding: 0 !important;
      overflow: visible;
    }

    .table-responsive {
      overflow-x: visible;
    }

    .agenda-table {
      display: block;
      width: 100%;
    }

    .agenda-table thead {
      display: none;
    }

    .agenda-table tbody {
      display: flex;
      flex-direction: column;
      gap: 0.85rem;
      width: 100%;
    }

    .copiloto-expand-row {
      display: block !important;
      width: 100% !important;
    }

    .copiloto-expand-row td {
      display: block !important;
      width: 100% !important;
      padding: 0 !important;
      box-sizing: border-box !important;
    }

    .todo-tr {
      display: grid;
      grid-template-areas:
        "drag status datetime actions"
        "task task task task"
        "notes notes notes notes";
      grid-template-columns: auto auto 1fr auto;
      align-items: center;
      gap: 0.65rem 0.75rem;
      padding: 0.95rem 1rem;
      border-radius: 14px;
      background: var(--surface-card, #ffffff);
      border: 1.5px solid var(--border, #cbd5e1);
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.05);
      cursor: default;
      transition: all 0.2s ease;
    }

    :global([data-theme="dark"]) .todo-tr {
      background: #1e222d;
      border: 2px solid #475569;
      box-shadow: 0 4px 18px rgba(0, 0, 0, 0.45);
    }

    :global([data-theme="dark"]) .todo-tr:hover {
      background: #252a37;
      border-color: rgba(99, 102, 241, 0.55);
    }

    .td-drag {
      grid-area: drag;
      padding: 0 !important;
      border: none !important;
      width: auto !important;
      display: flex;
      align-items: center;
      justify-content: flex-start;
    }

    .td-status {
      grid-area: status;
      padding: 0 !important;
      border: none !important;
      width: auto !important;
      display: flex;
      align-items: center;
      justify-content: flex-start;
    }

    .btn-check-toggle {
      font-size: 1.35rem;
    }

    .td-datetime {
      grid-area: datetime;
      padding: 0 !important;
      border: none !important;
      display: flex;
      align-items: center;
      min-width: 0;
    }

    .datetime-pill {
      font-size: 0.78rem;
      padding: 0.25rem 0.65rem;
      white-space: normal;
      line-height: 1.35;
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      border-radius: 8px;
    }

    .td-actions {
      grid-area: actions;
      padding: 0 !important;
      border: none !important;
      width: auto !important;
      display: flex;
      align-items: center;
      justify-content: flex-end;
    }

    .actions-group {
      gap: 0.45rem;
    }

    .td-task {
      grid-area: task;
      padding: 0.15rem 0 0 !important;
      border: none !important;
      width: 100% !important;
    }

    .task-title-text {
      font-size: 0.98rem;
      font-weight: 600;
      line-height: 1.45;
      word-break: break-word;
      color: var(--color, #0f172a);
    }

    .td-notes {
      grid-area: notes;
      padding: 0 !important;
      border: none !important;
      width: 100% !important;
    }

    .td-notes.empty-notes {
      display: none !important;
    }

    .notes-badge {
      display: flex;
      align-items: flex-start;
      gap: 0.45rem;
      width: 100%;
      max-width: 100% !important;
      white-space: normal !important;
      word-break: break-word;
      overflow: visible;
      text-overflow: clip;
      font-size: 0.82rem;
      line-height: 1.5;
      padding: 0.55rem 0.85rem;
      border-radius: 8px;
      background: rgba(99, 102, 241, 0.08);
      border: 1px solid rgba(99, 102, 241, 0.16);
      color: var(--text-muted, #475569);
    }

    :global([data-theme="dark"]) .notes-badge {
      background: rgba(99, 102, 241, 0.14);
      border-color: rgba(99, 102, 241, 0.25);
      color: #cbd5e1;
    }

    .text-muted-empty {
      display: none;
    }
  }

  @media (max-width: 440px) {
    .todo-tr {
      gap: 0.5rem 0.65rem;
      padding: 0.85rem 0.85rem;
    }

    .datetime-pill {
      font-size: 0.74rem;
      padding: 0.2rem 0.45rem;
    }

    .actions-group {
      gap: 0.35rem;
    }
  }

  /* BARRA DE FILTROS */
  .agenda-filter-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    margin-bottom: 1.25rem;
    flex-wrap: wrap;
  }

  .filter-tabs {
    display: inline-flex;
    background: rgba(15, 23, 42, 0.4);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    padding: 0.25rem;
    gap: 0.25rem;
  }

  .tab-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.45rem 0.95rem;
    border-radius: 9px;
    border: none;
    background: transparent;
    color: var(--text-muted, #94a3b8);
    font-size: 0.86rem;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .tab-btn:hover {
    color: #f1f5f9;
    background: rgba(255, 255, 255, 0.04);
  }

  .tab-btn.active {
    background: #3b82f6;
    color: #ffffff;
    font-weight: 600;
    box-shadow: 0 2px 8px rgba(59, 130, 246, 0.35);
  }

  .tab-btn.tab-tasks.active {
    background: #0ea5e9;
    box-shadow: 0 2px 8px rgba(14, 165, 233, 0.35);
  }

  .tab-btn.tab-calendar.active {
    background: #8b5cf6;
    box-shadow: 0 2px 8px rgba(139, 92, 246, 0.35);
  }

  .tab-btn.tab-crm.active {
    background: #f59e0b;
    box-shadow: 0 2px 8px rgba(245, 158, 11, 0.35);
  }

  .tab-btn.tab-my-day.active {
    background: linear-gradient(135deg, #f59e0b 0%, #ea580c 100%);
    box-shadow: 0 2px 10px rgba(245, 158, 11, 0.4);
    color: #ffffff;
  }

  .tab-btn.tab-my-day:hover {
    color: #fef08a;
  }

  /* ESTADO VACÍO ELEGANTE */
  .empty-state-card {
    padding: 2.25rem 1.5rem;
    text-align: center;
    border-radius: var(--radius-xl, 16px);
    margin-bottom: 1.5rem;
  }

  .my-day-celebrate {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.85rem;
  }

  .celebrate-sun {
    font-size: 2.5rem;
    color: #f59e0b;
    filter: drop-shadow(0 0 14px rgba(245, 158, 11, 0.4));
    animation: pulseSun 3s ease-in-out infinite;
  }

  @keyframes pulseSun {
    0%, 100% { transform: scale(1); }
    50% { transform: scale(1.1); }
  }

  .celebrate-text h3 {
    margin: 0;
    font-size: 1.15rem;
    font-weight: 700;
    color: var(--color, #0f172a);
  }

  .celebrate-text p {
    margin: 0.35rem 0 0;
    font-size: 0.88rem;
    color: var(--text-muted, #64748b);
  }

  .no-pending-hint {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.65rem;
    color: var(--text-muted, #64748b);
    font-size: 0.9rem;
  }

  .no-pending-hint i {
    font-size: 1.25rem;
    color: #10b981;
  }

  /* BADGES DE RECURRENCIA Y ATRASADA */
  .badge-recurrence {
    background: rgba(6, 182, 212, 0.12);
    color: #0891b2;
    border: 1px solid rgba(6, 182, 212, 0.28);
  }

  :global([data-theme="dark"]) .badge-recurrence {
    background: rgba(6, 182, 212, 0.18);
    color: #22d3ee;
    border-color: rgba(6, 182, 212, 0.35);
  }

  .badge-overdue {
    background: rgba(239, 68, 68, 0.12);
    color: #e11d48;
    border: 1px solid rgba(239, 68, 68, 0.28);
    font-weight: 800;
  }

  :global([data-theme="dark"]) .badge-overdue {
    background: rgba(239, 68, 68, 0.18);
    color: #fda4af;
    border-color: rgba(239, 68, 68, 0.35);
  }

  .datetime-pill.is-overdue-pill {
    background: rgba(239, 68, 68, 0.1);
    border: 1px solid rgba(239, 68, 68, 0.25);
    color: #be123c;
  }

  :global([data-theme="dark"]) .datetime-pill.is-overdue-pill {
    background: rgba(239, 68, 68, 0.16);
    color: #fca5a5;
  }

  /* SELECTOR DE REPETICIÓN EN FORMULARIO */
  .recurrence-picker-container {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
    width: 100%;
  }

  .recurrence-chips-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem;
  }

  .chip-recurrence-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.4rem 0.8rem;
    border-radius: 8px;
    border: 1px solid var(--border, #cbd5e1);
    background: var(--surface-card, #ffffff);
    color: var(--text-muted, #475569);
    font-family: 'Poppins', sans-serif;
    font-size: 0.8rem;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.15s cubic-bezier(0.4, 0, 0.2, 1);
  }

  :global([data-theme="dark"]) .chip-recurrence-btn {
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.12);
    color: #cbd5e1;
  }

  .chip-recurrence-btn:hover {
    border-color: var(--brand, #6366f1);
    color: var(--brand, #6366f1);
    background: rgba(99, 102, 241, 0.08);
  }

  .chip-recurrence-btn.is-active {
    background: linear-gradient(135deg, #6366f1 0%, #4f46e5 100%);
    border-color: #4f46e5;
    color: #ffffff;
    font-weight: 600;
    box-shadow: 0 2px 8px rgba(79, 70, 229, 0.35);
  }

  :global([data-theme="dark"]) .chip-recurrence-btn.is-active {
    background: linear-gradient(135deg, #6366f1 0%, #4f46e5 100%);
    border-color: #6366f1;
    color: #ffffff;
  }

  .recurrence-select-wrap {
    position: relative;
    display: flex;
    align-items: center;
    width: 100%;
  }

  .recurrence-select {
    width: 100%;
    appearance: none;
    -webkit-appearance: none;
    cursor: pointer;
    padding-right: 2.5rem;
    color-scheme: dark !important;
  }

  .recurrence-select option {
    background-color: #ffffff !important;
    color: #0f172a !important;
    padding: 0.5rem;
  }

  :global([data-theme="dark"]) .recurrence-select option {
    background-color: #1e1b4b !important;
    color: #f8fafc !important;
  }

  .recurrence-icon-hint {
    position: absolute;
    right: 0.9rem;
    pointer-events: none;
    color: var(--brand, #6366f1);
    font-size: 0.95rem;
  }

  .text-brand-pulse {
    color: #06b6d4 !important;
    animation: rotateSlow 8s linear infinite;
  }

  @keyframes rotateSlow {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }

  .recurrence-status-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    font-size: 0.78rem;
    font-weight: 500;
    color: #0891b2;
    background: rgba(6, 182, 212, 0.08);
    border: 1px solid rgba(6, 182, 212, 0.2);
    padding: 0.3rem 0.65rem;
    border-radius: 6px;
    width: fit-content;
  }

  :global([data-theme="dark"]) .recurrence-status-pill {
    color: #67e8f9;
    background: rgba(6, 182, 212, 0.15);
  }

  /* ACORDEÓN DE COMPLETADAS (SECCIÓN INFERIOR) */
  .completed-accordion-container {
    margin-top: 1.75rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .completed-accordion-header {
    width: 100%;
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 0.85rem 1.25rem;
    border-radius: 12px;
    border: 1px solid var(--border, #e2e8f0);
    background: var(--surface-card, #ffffff);
    cursor: pointer;
    transition: all 0.2s ease;
    font-family: 'Poppins', sans-serif;
  }

  :global([data-theme="dark"]) .completed-accordion-header {
    background: #181c24;
    border: 1.5px solid rgba(255, 255, 255, 0.14);
  }

  .completed-accordion-header:hover {
    border-color: var(--brand, #6366f1);
    background: rgba(99, 102, 241, 0.04);
  }

  .accordion-left {
    display: flex;
    align-items: center;
    gap: 0.65rem;
  }

  .accordion-left i {
    font-size: 0.85rem;
    color: var(--text-muted, #64748b);
    transition: transform 0.2s ease;
  }

  .accordion-title {
    font-size: 0.92rem;
    font-weight: 700;
    color: var(--color, #0f172a);
  }

  .completed-pill-count {
    background: rgba(16, 185, 129, 0.12);
    color: #059669;
    border: 1px solid rgba(16, 185, 129, 0.25);
    font-size: 0.74rem;
    font-weight: 700;
    padding: 0.15rem 0.5rem;
    border-radius: 99px;
  }

  :global([data-theme="dark"]) .completed-pill-count {
    background: rgba(16, 185, 129, 0.2);
    color: #34d399;
  }

  .accordion-hint-text {
    font-size: 0.8rem;
    color: var(--text-muted, #64748b);
  }

  .completed-table-card {
    border-left: 3px solid #10b981;
    opacity: 0.85;
    animation: fadeInSlide 0.2s ease;
  }

  .completed-agenda-table tbody tr.is-completed {
    opacity: 0.75;
  }

  .completed-agenda-table tbody tr.is-completed:hover {
    opacity: 1;
  }

  .completed-scope-bar {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .scope-toggle-btn {
    padding: 0.3rem 0.75rem;
    border-radius: 99px;
    border: 1px solid var(--border, #e2e8f0);
    background: var(--surface-card, #ffffff);
    color: var(--text-muted, #64748b);
    font-size: 0.76rem;
    font-weight: 600;
    cursor: pointer;
  }

  .scope-toggle-btn.active {
    background: rgba(16, 185, 129, 0.14);
    border-color: rgba(16, 185, 129, 0.4);
    color: #059669;
  }

  :global([data-theme="dark"]) .scope-toggle-btn {
    background: #181c24;
    border-color: rgba(255, 255, 255, 0.14);
    color: #94a3b8;
  }

  :global([data-theme="dark"]) .scope-toggle-btn.active {
    background: rgba(16, 185, 129, 0.22);
    color: #34d399;
  }

  .agenda-hover-tooltip {
    position: fixed;
    z-index: 9999;
    pointer-events: none;
    max-width: 380px;
    width: max-content;
    padding: 0.7rem 0.9rem;
    border-radius: 10px;
    background: #0f172a;
    color: #f8fafc;
    border: 1px solid rgba(148, 163, 184, 0.35);
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
    font-size: 0.82rem;
    line-height: 1.4;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .agenda-hover-tooltip.place-top {
    transform: translateY(-100%);
  }

  .tooltip-date {
    font-size: 0.72rem;
    font-weight: 700;
    color: #38bdf8;
    margin-bottom: 0.25rem;
  }

  .tooltip-title {
    font-weight: 700;
    color: #ffffff;
  }

  .tooltip-notes {
    margin-top: 0.35rem;
    padding-top: 0.35rem;
    border-top: 1px solid rgba(148, 163, 184, 0.25);
    font-size: 0.78rem;
    color: #cbd5e1;
  }

  :global([data-theme="dark"]) .agenda-hover-tooltip {
    background: #1e293b;
    border-color: rgba(212, 175, 55, 0.4);
  }
</style>
