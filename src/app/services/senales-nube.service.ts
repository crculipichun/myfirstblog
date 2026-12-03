import { Injectable } from '@angular/core';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { BehaviorSubject } from 'rxjs';
import { SUPABASE_ANON_KEY, SUPABASE_URL } from '../config/supabase.config';
import { HuellaWifi, ReferenciaWifi } from '../data/referencias-wifi.data';
import { MAPA_ACTIVO } from '../data/mapa-simulado.data';
import { LecturaRadio, MuestraRadio, muestraValida } from './localizacion-wifi';

/**
 * Guarda en Supabase, en la tabla `wifi_lecturas`, cada señal Wi-Fi capturada
 * desde los dispositivos (una fila por señal) y la descarga desde esa misma
 * tabla para que todos los teléfonos naveguen con las mismas mediciones.
 *
 * Además, las señales quedan incorporadas al código con
 * `npm run senales:incorporar`, que escribe los archivos de
 * `src/assets/mapa-radio/` antes de compilar la APK (funciona sin conexión).
 *
 * Si no hay conexión, lo capturado queda en una cola local y se sube después.
 */

export const TABLA_WIFI_LECTURAS = 'wifi_lecturas';

/** Una fila por cada señal leída. `grupo` reúne las señales de una misma captura. */
export interface FilaWifiLectura {
  clave: string;
  grupo: string;
  mapa_id: string;
  tipo: 'recorrido' | 'punto' | 'huella';
  nivel: number | null;
  origen_id: string;
  destino_id: string;
  nodo_id: string | null;
  nombre: string | null;
  fraccion: number | null;
  fuente: string;
  ap: string | null;
  ssid: string | null;
  bssid: string | null;
  banda: string | null;
  frecuencia_mhz: number | null;
  canal: string | null;
  rssi: number | null;
  distancia_m: number | null;
  desviacion_m: number | null;
  usar_para_comparar: boolean | null;
  rssi_minimo: number | null;
  timestamp_ms: number | null;
  capturado_en: string | null;
  dispositivo: string;
}

interface ColaPendiente {
  lecturas: FilaWifiLectura[];
}

export interface EstadoSenalesNube {
  sincronizando: boolean;
  ultimaSincronizacion: string | null;
  pendientes: number;
  error: string | null;
}

const COLUMNAS =
  'grupo, tipo, nivel, origen_id, destino_id, nodo_id, nombre, fraccion, fuente, ap, ssid, bssid, ' +
  'frecuencia_mhz, canal, rssi, distancia_m, desviacion_m, usar_para_comparar, rssi_minimo, timestamp_ms, capturado_en';
const PAGINA = 1000;
const LOTE_SUBIDA = 500;
const MAXIMO_COLA = 200000;
const BSSID = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i;

export function claveMuestraRadio(m: MuestraRadio, dispositivo = ''): string {
  return [dispositivo, m.nivel, m.origenId, m.destinoId, m.fuente, m.timestamp, m.fraccion.toFixed(4)].join('|');
}

export function huellaRemotaValida(valor: unknown): valor is HuellaWifi {
  if (!valor || typeof valor !== 'object') return false;
  const h = valor as Partial<HuellaWifi>;
  return (
    typeof h.id === 'string' &&
    typeof h.nombre === 'string' &&
    typeof h.hora === 'string' &&
    typeof h.observacion === 'string' &&
    Array.isArray(h.nodoIds) &&
    h.nodoIds.length === 1 &&
    typeof h.nodoIds[0] === 'string' &&
    Array.isArray(h.lecturas) &&
    h.lecturas.length > 0 &&
    h.lecturas.every(r =>
      r &&
      typeof r.ssid === 'string' &&
      typeof r.canal === 'string' &&
      (r.bssid === null || (typeof r.bssid === 'string' && BSSID.test(r.bssid))) &&
      Number.isFinite(r.rssi) && r.rssi >= -120 && r.rssi <= 0
    )
  );
}

/** Reconstruye muestras de radio y huellas a partir de las filas de wifi_lecturas. */
export function senalesDesdeFilas(filas: readonly Partial<FilaWifiLectura>[]): {
  muestras: MuestraRadio[];
  huellas: HuellaWifi[];
} {
  const grupos = new Map<string, Partial<FilaWifiLectura>[]>();
  for (const f of filas) {
    if (!f || typeof f.grupo !== 'string' || !f.grupo) continue;
    const lista = grupos.get(f.grupo);
    if (lista) lista.push(f);
    else grupos.set(f.grupo, [f]);
  }

  const muestras: MuestraRadio[] = [];
  const huellas: HuellaWifi[] = [];
  const numero = (v: unknown): number | undefined => {
    if (v === null || v === undefined || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };

  for (const [grupo, lista] of grupos) {
    const f0 = lista[0];
    if (f0.tipo === 'huella') {
      const huella = {
        id: grupo,
        nombre: f0.nombre ?? f0.nodo_id ?? f0.origen_id ?? '',
        nodoIds: [f0.nodo_id ?? f0.origen_id ?? ''],
        hora: f0.capturado_en ?? new Date(numero(f0.timestamp_ms) ?? 0).toISOString(),
        observacion: 'Captura Wi-Fi guardada desde un dispositivo en un punto confirmado.',
        tipo: 'registro-local' as const,
        lecturas: lista.map((f): ReferenciaWifi => {
          const frecuencia = numero(f.frecuencia_mhz);
          const minimo = numero(f.rssi_minimo);
          return {
            ...(minimo !== undefined ? { rssiMinimo: minimo } : {}),
            ssid: f.ssid ?? '',
            bssid: f.bssid && BSSID.test(f.bssid) ? f.bssid.toLowerCase() : null,
            rssi: numero(f.rssi) ?? NaN,
            canal: f.canal ?? '—',
            ...(frecuencia !== undefined ? { frecuenciaMhz: frecuencia } : {}),
            usarParaComparar: f.usar_para_comparar ?? (
              frecuencia !== undefined && frecuencia >= 2400 && frecuencia < 2500 && (numero(f.rssi) ?? -999) >= -85
            )
          };
        })
      };
      if (huellaRemotaValida(huella)) huellas.push(huella);
      continue;
    }

    const lecturas: LecturaRadio[] = lista
      .filter(f => typeof f.ap === 'string' && f.ap)
      .map(f => {
        const l: LecturaRadio = { ap: f.ap! };
        const rssi = numero(f.rssi);
        const distancia = numero(f.distancia_m);
        const desviacion = numero(f.desviacion_m);
        if (rssi !== undefined) l.rssi = rssi;
        if (distancia !== undefined) l.distanciaM = distancia;
        if (desviacion !== undefined) l.desviacionM = desviacion;
        return l;
      });
    const muestra = {
      nivel: numero(f0.nivel) ?? NaN,
      origenId: f0.origen_id ?? '',
      destinoId: f0.destino_id ?? '',
      fraccion: numero(f0.fraccion) ?? 0,
      fuente: f0.fuente as MuestraRadio['fuente'],
      timestamp: numero(f0.timestamp_ms) ?? 0,
      lecturas
    };
    if (lecturas.length && Number.isFinite(muestra.nivel) && muestraValida(muestra)) muestras.push(muestra);
  }

  return { muestras, huellas };
}

@Injectable({ providedIn: 'root' })
export class SenalesNubeService {
  private readonly claveDispositivo = 'navinside.dispositivo.v1';
  private readonly claveCola = 'navinside.wifi-lecturas-pendientes.v1';

  private clienteInterno: SupabaseClient | null = null;
  private cola: ColaPendiente = { lecturas: [] };
  private subiendo: Promise<void> | null = null;
  private descarga: Promise<void> | null = null;

  /** Muestras de recorrido/punto (mapa de radio) descargadas de wifi_lecturas. */
  private muestrasCompartidas: MuestraRadio[] = [];
  /** Huellas Wi-Fi por punto incorporadas al código o descargadas. */
  private huellasCompartidas: HuellaWifi[] = [];

  readonly dispositivo: string;
  readonly version$ = new BehaviorSubject(0);
  readonly estado$ = new BehaviorSubject<EstadoSenalesNube>({
    sincronizando: false,
    ultimaSincronizacion: null,
    pendientes: 0,
    error: null
  });

  constructor() {
    this.dispositivo = this.obtenerDispositivo();
    try {
      const datos = JSON.parse(localStorage.getItem(this.claveCola) ?? 'null') as Partial<ColaPendiente> | null;
      if (datos && Array.isArray(datos.lecturas)) this.cola = { lecturas: datos.lecturas };
    } catch {
      this.cola = { lecturas: [] };
    }
    this.publicarEstado({});
    if (typeof window !== 'undefined') {
      window.addEventListener?.('online', () => void this.subirPendientes());
    }
  }

  get muestras(): readonly MuestraRadio[] {
    return this.muestrasCompartidas;
  }

  /** Todas las huellas (también las de este teléfono): las usa el cursor al navegar. */
  get todasLasHuellas(): readonly HuellaWifi[] {
    return this.huellasCompartidas;
  }

  /** Huellas compartidas, sin las de este mismo dispositivo (esas ya están en local). */
  get huellas(): readonly HuellaWifi[] {
    const propio = `@${this.dispositivo}`;
    return this.huellasCompartidas.filter(h => !h.id.endsWith(propio));
  }

  /** Carga las señales incorporadas en el código y las de wifi_lecturas. */
  sincronizar(): Promise<void> {
    this.descarga ??= (async () => {
      this.publicarEstado({ sincronizando: true, error: null });
      await this.cargarIncorporadas();
      let error: string | null = null;
      try {
        await this.descargarDeBase();
      } catch (e) {
        error = e instanceof Error ? e.message : 'sin-conexion';
      }
      await this.subirPendientes();
      this.publicarEstado({
        sincronizando: false,
        error: error ?? this.estado$.value.error,
        ultimaSincronizacion: error ? this.estado$.value.ultimaSincronizacion : new Date().toISOString()
      });
    })().finally(() => {
      this.descarga = null;
    });
    return this.descarga;
  }

  /** Guarda en wifi_lecturas las muestras del mapa de radio capturadas en este dispositivo. */
  guardarMuestras(muestras: readonly MuestraRadio[]): void {
    const filas = muestras.filter(muestraValida).flatMap(m => this.filasLecturaMuestra(m));
    if (!filas.length) return;
    this.encolar(filas);
    void this.subirPendientes();
  }

  /** Guarda en wifi_lecturas una huella Wi-Fi capturada en un punto confirmado. */
  guardarHuella(huella: HuellaWifi, nivel: number | null = null): void {
    if (!huellaRemotaValida(huella)) return;
    const filas = this.filasLecturaHuella(huella, nivel);
    this.encolar(filas);
    this.agregarHuellas([{ ...huella, id: filas[0].grupo }]);
    void this.subirPendientes();
  }

  subirPendientes(): Promise<void> {
    if (!this.cola.lecturas.length) return Promise.resolve();
    this.subiendo ??= (async () => {
      const cliente = this.cliente();
      if (!cliente) return;
      try {
        while (this.cola.lecturas.length) {
          const lote = this.cola.lecturas.slice(0, LOTE_SUBIDA);
          const { error } = await cliente
            .from(TABLA_WIFI_LECTURAS)
            .upsert(lote, { onConflict: 'clave', ignoreDuplicates: true });
          if (error) throw new Error(`${TABLA_WIFI_LECTURAS}: ${error.message}`);
          this.cola.lecturas = this.cola.lecturas.slice(lote.length);
          this.guardarCola();
        }
        this.publicarEstado({ error: null });
      } catch (e) {
        this.publicarEstado({ error: e instanceof Error ? e.message : 'sin-conexion' });
      }
    })().finally(() => {
      this.subiendo = null;
    });
    return this.subiendo;
  }

  private async cargarIncorporadas(): Promise<void> {
    try {
      const respuesta = await fetch('assets/mapa-radio/huellas-capturadas.json', { cache: 'no-cache' });
      const datos: unknown = respuesta.ok ? await respuesta.json() : null;
      const lista = datos && typeof datos === 'object' && Array.isArray((datos as { huellas?: unknown }).huellas)
        ? (datos as { huellas: unknown[] }).huellas
        : [];
      this.agregarHuellas(lista.filter(huellaRemotaValida));
    } catch {
      // Sin archivo incorporado: se usa solo la base de datos.
    }
  }

  private async descargarDeBase(): Promise<void> {
    const cliente = this.cliente();
    if (!cliente) throw new Error('sin-cliente');

    const filas: Partial<FilaWifiLectura>[] = [];
    for (let desde = 0; ; desde += PAGINA) {
      const { data, error } = await cliente
        .from(TABLA_WIFI_LECTURAS)
        .select(COLUMNAS)
        .eq('mapa_id', MAPA_ACTIVO.id)
        .order('clave')
        .range(desde, desde + PAGINA - 1);
      if (error) throw new Error(`${TABLA_WIFI_LECTURAS}: ${error.message}`);
      const pagina = (data ?? []) as unknown as Partial<FilaWifiLectura>[];
      filas.push(...pagina);
      if (pagina.length < PAGINA) break;
    }

    const { muestras, huellas } = senalesDesdeFilas(filas);
    this.agregarHuellas(huellas);
    this.agregarCompartidas(muestras);
  }

  private agregarCompartidas(nuevas: readonly MuestraRadio[]): void {
    if (!nuevas.length) return;
    const vistas = new Set(this.muestrasCompartidas.map(m => claveMuestraRadio(m)));
    const agregadas = nuevas.filter(m => {
      const clave = claveMuestraRadio(m);
      if (vistas.has(clave)) return false;
      vistas.add(clave);
      return true;
    });
    if (!agregadas.length) return;
    this.muestrasCompartidas = [...this.muestrasCompartidas, ...agregadas];
    this.version$.next(this.version$.value + 1);
  }

  private agregarHuellas(nuevas: readonly HuellaWifi[]): void {
    if (!nuevas.length) return;
    const porId = new Map(this.huellasCompartidas.map(h => [h.id, h]));
    let cambio = false;
    for (const h of nuevas) {
      const previa = porId.get(h.id);
      if (!previa || previa.hora < h.hora) {
        porId.set(h.id, h);
        cambio = true;
      }
    }
    if (!cambio) return;
    this.huellasCompartidas = [...porId.values()];
    this.version$.next(this.version$.value + 1);
  }

  private encolar(filas: FilaWifiLectura[]): void {
    const nuevas = new Set(filas.map(f => f.clave));
    this.cola.lecturas = [
      ...this.cola.lecturas.filter(f => !nuevas.has(f.clave)),
      ...filas
    ].slice(-MAXIMO_COLA);
    this.guardarCola();
  }

  private filasLecturaMuestra(m: MuestraRadio): FilaWifiLectura[] {
    const grupo = claveMuestraRadio(m, this.dispositivo);
    const enPunto = m.origenId === m.destinoId;
    return m.lecturas.map((l, i) => ({
      clave: `${grupo}|${l.ap}|${i}`,
      grupo,
      mapa_id: MAPA_ACTIVO.id,
      tipo: enPunto ? 'punto' : 'recorrido',
      nivel: m.nivel,
      origen_id: m.origenId,
      destino_id: m.destinoId,
      nodo_id: enPunto ? m.origenId : null,
      nombre: null,
      fraccion: m.fraccion,
      fuente: m.fuente,
      ap: l.ap,
      ssid: null,
      bssid: null,
      banda: l.ap.split(':')[0] ?? null,
      frecuencia_mhz: null,
      canal: null,
      rssi: l.rssi ?? null,
      distancia_m: l.distanciaM ?? null,
      desviacion_m: l.desviacionM ?? null,
      usar_para_comparar: null,
      rssi_minimo: null,
      timestamp_ms: m.timestamp,
      capturado_en: m.timestamp > 0 ? new Date(m.timestamp).toISOString() : null,
      dispositivo: this.dispositivo
    }));
  }

  private filasLecturaHuella(h: HuellaWifi, nivel: number | null): FilaWifiLectura[] {
    const grupo = h.id.includes('@') ? h.id : `${h.id}@${this.dispositivo}`;
    const instante = Date.parse(h.hora);
    return h.lecturas.map((l, i) => ({
      clave: `${grupo}|${h.hora}|${l.bssid ?? l.ssid}|${i}`,
      grupo,
      mapa_id: MAPA_ACTIVO.id,
      tipo: 'huella',
      nivel,
      origen_id: h.nodoIds[0],
      destino_id: h.nodoIds[0],
      nodo_id: h.nodoIds[0],
      nombre: h.nombre,
      fraccion: null,
      fuente: 'escaneo',
      ap: null,
      ssid: l.ssid,
      bssid: l.bssid,
      banda: l.frecuenciaMhz === undefined ? null : l.frecuenciaMhz < 2500 ? '2' : l.frecuenciaMhz < 5925 ? '5' : '6',
      frecuencia_mhz: l.frecuenciaMhz ?? null,
      canal: l.canal,
      rssi: l.rssi,
      distancia_m: null,
      desviacion_m: null,
      usar_para_comparar: l.usarParaComparar ?? true,
      rssi_minimo: l.rssiMinimo ?? null,
      timestamp_ms: Number.isFinite(instante) ? instante : null,
      capturado_en: h.hora,
      dispositivo: this.dispositivo
    }));
  }

  private cliente(): SupabaseClient | null {
    if (this.clienteInterno) return this.clienteInterno;
    try {
      this.clienteInterno = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false }
      });
    } catch {
      this.clienteInterno = null;
    }
    return this.clienteInterno;
  }

  private guardarCola(): void {
    try {
      localStorage.setItem(this.claveCola, JSON.stringify(this.cola));
    } catch {
      // Si el almacenamiento está lleno, la cola sigue en memoria hasta subirse.
    }
    this.publicarEstado({});
  }

  private publicarEstado(cambios: Partial<EstadoSenalesNube>): void {
    this.estado$.next({
      ...this.estado$.value,
      ...cambios,
      pendientes: this.cola.lecturas.length
    });
  }

  private obtenerDispositivo(): string {
    try {
      const guardado = localStorage.getItem(this.claveDispositivo);
      if (guardado && /^[a-z0-9-]{6,40}$/i.test(guardado)) return guardado;
      const nuevo = typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `disp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(this.claveDispositivo, nuevo);
      return nuevo;
    } catch {
      return `disp-${Date.now().toString(36)}`;
    }
  }
}
