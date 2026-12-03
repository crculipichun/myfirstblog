import { Injectable } from '@angular/core';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { BehaviorSubject } from 'rxjs';
import { SUPABASE_ANON_KEY, SUPABASE_URL } from '../config/supabase.config';
import { HuellaWifi } from '../data/referencias-wifi.data';
import { MAPA_ACTIVO } from '../data/mapa-simulado.data';
import { MuestraRadio, muestraValida } from './localizacion-wifi';

/**
 * Guarda en Supabase las señales Wi-Fi capturadas desde los dispositivos y las
 * descarga para que todos los teléfonos naveguen con las mismas mediciones.
 *
 * Además de la base de datos, las señales quedan incorporadas al código con
 * `npm run senales:incorporar`, que escribe los archivos de
 * `src/assets/mapa-radio/` antes de compilar la APK (funciona sin conexión).
 *
 * Si no hay conexión, lo capturado queda en una cola local y se sube después.
 */

interface FilaMuestraRadio {
  clave: string;
  mapa_id: string;
  nivel: number;
  origen_id: string;
  destino_id: string;
  fraccion: number;
  fuente: MuestraRadio['fuente'];
  timestamp_ms: number;
  lecturas: MuestraRadio['lecturas'];
  dispositivo: string;
}

interface FilaHuellaWifi {
  id: string;
  mapa_id: string;
  nodo_id: string;
  nombre: string;
  tipo: string | null;
  hora: string;
  observacion: string;
  lecturas: HuellaWifi['lecturas'];
  dispositivo: string;
}

/** Una fila por cada señal leída (tabla wifi_lecturas). */
interface FilaWifiLectura {
  clave: string;
  mapa_id: string;
  tipo: 'recorrido' | 'punto' | 'huella';
  nivel: number | null;
  origen_id: string;
  destino_id: string;
  nodo_id: string | null;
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
  timestamp_ms: number | null;
  capturado_en: string | null;
  dispositivo: string;
}

interface ColaPendiente {
  muestras: FilaMuestraRadio[];
  huellas: FilaHuellaWifi[];
  lecturas: FilaWifiLectura[];
}

export interface EstadoSenalesNube {
  sincronizando: boolean;
  ultimaSincronizacion: string | null;
  pendientes: number;
  error: string | null;
}

const TABLA_MUESTRAS = 'muestras_radio';
const TABLA_HUELLAS = 'huellas_wifi';
const TABLA_LECTURAS = 'wifi_lecturas';
const PAGINA = 1000;
const LOTE_SUBIDA = 500;
const MAXIMO_COLA = 20000;
const MAXIMO_COLA_LECTURAS = 200000;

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
      (r.bssid === null || (typeof r.bssid === 'string' && /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(r.bssid))) &&
      Number.isFinite(r.rssi) && r.rssi >= -120 && r.rssi <= 0
    )
  );
}

@Injectable({ providedIn: 'root' })
export class SenalesNubeService {
  private readonly claveDispositivo = 'navinside.dispositivo.v1';
  private readonly claveCola = 'navinside.senales-pendientes.v1';

  private clienteInterno: SupabaseClient | null = null;
  private cola: ColaPendiente = { muestras: [], huellas: [], lecturas: [] };
  private subiendo: Promise<void> | null = null;
  private descarga: Promise<void> | null = null;

  /** Muestras de recorrido/punto (mapa de radio) incorporadas al código o descargadas. */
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
      if (datos && Array.isArray(datos.muestras) && Array.isArray(datos.huellas)) {
        this.cola = {
          muestras: datos.muestras,
          huellas: datos.huellas,
          lecturas: Array.isArray(datos.lecturas) ? datos.lecturas : []
        };
      }
    } catch {
      this.cola = { muestras: [], huellas: [], lecturas: [] };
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

  /** Carga las señales incorporadas en el código y las de la base de datos. */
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
        error,
        ultimaSincronizacion: error ? this.estado$.value.ultimaSincronizacion : new Date().toISOString()
      });
    })().finally(() => {
      this.descarga = null;
    });
    return this.descarga;
  }

  /** Encola y sube muestras del mapa de radio capturadas en este dispositivo. */
  guardarMuestras(muestras: readonly MuestraRadio[]): void {
    const filas = muestras.filter(muestraValida).map(m => this.filaMuestra(m));
    if (!filas.length) return;
    this.cola.muestras = [...this.cola.muestras, ...filas].slice(-MAXIMO_COLA);
    this.encolarLecturas(muestras.filter(muestraValida).flatMap(m => this.filasLecturaMuestra(m)));
    this.guardarCola();
    void this.subirPendientes();
  }

  /** Encola y sube una huella Wi-Fi capturada en un punto confirmado. */
  guardarHuella(huella: HuellaWifi, nivel: number | null = null): void {
    if (!huellaRemotaValida(huella)) return;
    const fila = this.filaHuella(huella);
    this.cola.huellas = [...this.cola.huellas.filter(h => h.id !== fila.id), fila];
    this.encolarLecturas(this.filasLecturaHuella(huella, nivel));
    this.guardarCola();
    this.agregarHuellas([{ ...huella, id: fila.id }]);
    void this.subirPendientes();
  }

  subirPendientes(): Promise<void> {
    if (!this.cola.muestras.length && !this.cola.huellas.length && !this.cola.lecturas.length) return Promise.resolve();
    this.subiendo ??= (async () => {
      const cliente = this.cliente();
      if (!cliente) return;
      try {
        while (this.cola.huellas.length) {
          const lote = this.cola.huellas.slice(0, LOTE_SUBIDA);
          const { error } = await cliente.from(TABLA_HUELLAS).upsert(lote, { onConflict: 'id' });
          if (error) throw new Error(error.message);
          this.cola.huellas = this.cola.huellas.slice(lote.length);
          this.guardarCola();
        }
        while (this.cola.muestras.length) {
          const lote = this.cola.muestras.slice(0, LOTE_SUBIDA);
          const { error } = await cliente
            .from(TABLA_MUESTRAS)
            .upsert(lote, { onConflict: 'clave', ignoreDuplicates: true });
          if (error) throw new Error(error.message);
          this.cola.muestras = this.cola.muestras.slice(lote.length);
          this.guardarCola();
        }
        while (this.cola.lecturas.length) {
          const lote = this.cola.lecturas.slice(0, LOTE_SUBIDA);
          const { error } = await cliente
            .from(TABLA_LECTURAS)
            .upsert(lote, { onConflict: 'clave', ignoreDuplicates: true });
          if (error) throw new Error(`${TABLA_LECTURAS}: ${error.message}`);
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
    const mapaId = MAPA_ACTIVO.id;

    const huellas: HuellaWifi[] = [];
    for (let desde = 0; ; desde += PAGINA) {
      const { data, error } = await cliente
        .from(TABLA_HUELLAS)
        .select('id, nodo_id, nombre, tipo, hora, observacion, lecturas')
        .eq('mapa_id', mapaId)
        .order('id')
        .range(desde, desde + PAGINA - 1);
      if (error) throw new Error(error.message);
      const filas = (data ?? []) as Omit<FilaHuellaWifi, 'mapa_id' | 'dispositivo'>[];
      for (const f of filas) {
        const huella = {
          id: f.id,
          nombre: f.nombre,
          nodoIds: [f.nodo_id],
          hora: f.hora,
          observacion: f.observacion,
          lecturas: f.lecturas,
          ...(f.tipo === 'registro-local' ? { tipo: 'registro-local' as const } : {})
        };
        if (huellaRemotaValida(huella)) huellas.push(huella);
      }
      if (filas.length < PAGINA) break;
    }

    const muestras: MuestraRadio[] = [];
    for (let desde = 0; ; desde += PAGINA) {
      const { data, error } = await cliente
        .from(TABLA_MUESTRAS)
        .select('nivel, origen_id, destino_id, fraccion, fuente, timestamp_ms, lecturas')
        .eq('mapa_id', mapaId)
        .order('id')
        .range(desde, desde + PAGINA - 1);
      if (error) throw new Error(error.message);
      const filas = (data ?? []) as Omit<FilaMuestraRadio, 'clave' | 'mapa_id' | 'dispositivo'>[];
      for (const f of filas) {
        const muestra = {
          nivel: Number(f.nivel),
          origenId: f.origen_id,
          destinoId: f.destino_id,
          fraccion: Number(f.fraccion),
          fuente: f.fuente,
          timestamp: Number(f.timestamp_ms),
          lecturas: f.lecturas
        };
        if (muestraValida(muestra)) muestras.push(muestra);
      }
      if (filas.length < PAGINA) break;
    }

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

  private filaMuestra(m: MuestraRadio): FilaMuestraRadio {
    return {
      clave: claveMuestraRadio(m, this.dispositivo),
      mapa_id: MAPA_ACTIVO.id,
      nivel: m.nivel,
      origen_id: m.origenId,
      destino_id: m.destinoId,
      fraccion: m.fraccion,
      fuente: m.fuente,
      timestamp_ms: m.timestamp,
      lecturas: m.lecturas.map(l => ({ ...l })),
      dispositivo: this.dispositivo
    };
  }

  private encolarLecturas(filas: FilaWifiLectura[]): void {
    if (!filas.length) return;
    const nuevas = new Set(filas.map(f => f.clave));
    this.cola.lecturas = [
      ...this.cola.lecturas.filter(f => !nuevas.has(f.clave)),
      ...filas
    ].slice(-MAXIMO_COLA_LECTURAS);
  }

  private filasLecturaMuestra(m: MuestraRadio): FilaWifiLectura[] {
    const base = claveMuestraRadio(m, this.dispositivo);
    const enPunto = m.origenId === m.destinoId;
    return m.lecturas.map((l, i) => ({
      clave: `${base}|${l.ap}|${i}`,
      mapa_id: MAPA_ACTIVO.id,
      tipo: enPunto ? 'punto' : 'recorrido',
      nivel: m.nivel,
      origen_id: m.origenId,
      destino_id: m.destinoId,
      nodo_id: enPunto ? m.origenId : null,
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
      timestamp_ms: m.timestamp,
      capturado_en: m.timestamp > 0 ? new Date(m.timestamp).toISOString() : null,
      dispositivo: this.dispositivo
    }));
  }

  private filasLecturaHuella(h: HuellaWifi, nivel: number | null): FilaWifiLectura[] {
    const id = h.id.includes('@') ? h.id : `${h.id}@${this.dispositivo}`;
    const instante = Date.parse(h.hora);
    return h.lecturas.map((l, i) => ({
      clave: `${id}|${h.hora}|${l.bssid ?? l.ssid}|${i}`,
      mapa_id: MAPA_ACTIVO.id,
      tipo: 'huella',
      nivel,
      origen_id: h.nodoIds[0],
      destino_id: h.nodoIds[0],
      nodo_id: h.nodoIds[0],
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
      timestamp_ms: Number.isFinite(instante) ? instante : null,
      capturado_en: h.hora,
      dispositivo: this.dispositivo
    }));
  }

  private filaHuella(h: HuellaWifi): FilaHuellaWifi {
    const id = h.id.includes('@') ? h.id : `${h.id}@${this.dispositivo}`;
    return {
      id,
      mapa_id: MAPA_ACTIVO.id,
      nodo_id: h.nodoIds[0],
      nombre: h.nombre,
      tipo: h.tipo ?? null,
      hora: h.hora,
      observacion: h.observacion,
      lecturas: h.lecturas.map(l => ({ ...l })),
      dispositivo: this.dispositivo
    };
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
      pendientes: this.cola.muestras.length + this.cola.huellas.length + this.cola.lecturas.length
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
