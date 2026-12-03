import { inject, Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import { HUELLAS_WIFI } from '../data/referencias-wifi.data';
import { MapaService } from './mapa.service';
import { claveMuestraRadio, SenalesNubeService } from './senales-nube.service';
import {
  bssidValido,
  claveAp,
  frecuenciaDesdeCanal,
  MapaRadio,
  mapaRadioValido,
  MuestraRadio,
  muestrasDesdeHuellas,
  muestraValida
} from './localizacion-wifi';

/** Punto calibrado: el cursor solo entra ahí si todas sus redes llegan con la intensidad mínima. */
export interface ZonaCalibrada {
  nodoId: string;
  nivel: number;
  condiciones: { ap: string; rssiMinimo: number }[];
}

@Injectable({ providedIn: 'root' })
export class MapaRadioService {
  private readonly mapa = inject(MapaService);
  private readonly nube = inject(SenalesNubeService);
  private readonly clave = 'navinside.mapa-radio.v1';
  private readonly maximoLocal = 30000;
  private readonly claveMigracion = 'navinside.mapa-radio.subido.v1';

  private incluidas: MuestraRadio[] = [];
  private locales: MuestraRadio[] = [];
  private huellas: MuestraRadio[] | null = null;
  private cargaIncluidas: Promise<void> | null = null;

  readonly version$ = new BehaviorSubject(0);

  private versionNube = -1;
  private compartidasHuellas: MuestraRadio[] = [];

  constructor() {
    this.nube.version$.subscribe(() => this.version$.next(this.version$.value + 1));
    try {
      const datos: unknown = JSON.parse(localStorage.getItem(this.clave) ?? 'null');
      if (mapaRadioValido(datos)) this.locales = datos.muestras;
    } catch {
      this.locales = [];
    }
    // Sube una sola vez lo que ya estaba guardado en este teléfono antes de esta versión
    // (por ejemplo, las mediciones tomadas con la APK anterior).
    try {
      if (this.locales.length && !localStorage.getItem(this.claveMigracion)) {
        this.nube.guardarMuestras(this.locales);
        localStorage.setItem(this.claveMigracion, new Date().toISOString());
      }
    } catch {
      // Se reintenta en el próximo inicio.
    }
  }

  cargarIncluidas(): Promise<void> {
    this.cargaIncluidas ??= (async () => {
      try {
        const respuesta = await fetch('assets/mapa-radio/mapa-radio.json', { cache: 'no-cache' });
        const datos: unknown = respuesta.ok ? await respuesta.json() : null;
        if (mapaRadioValido(datos)) {
          this.incluidas = datos.muestras;
          this.version$.next(this.version$.value + 1);
        }
      } catch {
        this.incluidas = [];
      }
      // Señales guardadas por todos los dispositivos en la base de datos.
      void this.nube.sincronizar();
    })();
    return this.cargaIncluidas;
  }

  muestras(nivel: number): MuestraRadio[] {
    this.huellas ??= muestrasDesdeHuellas(
      HUELLAS_WIFI,
      id => this.mapa.obtenerNodoPorId(id)?.nivel ?? null
    );
    return this.sinDuplicados([
      ...this.incluidas,
      ...this.locales,
      ...this.nube.muestras,
      ...this.huellas,
      ...this.muestrasHuellasNube()
    ]).filter(m => m.nivel === nivel);
  }

  /** Puntos calibrados con intensidad mínima en un nivel (la última calibración de cada punto manda). */
  zonasCalibradas(nivel: number): ZonaCalibrada[] {
    const porNodo = new Map<string, { hora: string; zona: ZonaCalibrada }>();
    for (const huella of [...HUELLAS_WIFI, ...this.nube.todasLasHuellas]) {
      if (huella.nodoIds.length !== 1) continue;
      const nodoId = huella.nodoIds[0];
      if (this.mapa.obtenerNodoPorId(nodoId)?.nivel !== nivel) continue;
      const condiciones = huella.lecturas
        .filter(l => typeof l.rssiMinimo === 'number' && bssidValido(l.bssid))
        .map(l => ({
          ap: claveAp(l.bssid!, l.frecuenciaMhz ?? frecuenciaDesdeCanal(l.canal) ?? 2437),
          rssiMinimo: l.rssiMinimo!
        }));
      if (!condiciones.length) continue;
      const previa = porNodo.get(nodoId);
      if (!previa || previa.hora < huella.hora) porNodo.set(nodoId, { hora: huella.hora, zona: { nodoId, nivel, condiciones } });
    }
    return [...porNodo.values()].map(v => v.zona);
  }

  private muestrasHuellasNube(): MuestraRadio[] {
    const version = this.nube.version$.value;
    if (version !== this.versionNube) {
      this.versionNube = version;
      this.compartidasHuellas = muestrasDesdeHuellas(
        this.nube.todasLasHuellas,
        id => this.mapa.obtenerNodoPorId(id)?.nivel ?? null
      );
    }
    return this.compartidasHuellas;
  }

  private sinDuplicados(lista: MuestraRadio[]): MuestraRadio[] {
    const vistas = new Set<string>();
    return lista.filter(m => {
      if (m.timestamp === 0) return true;
      const clave = claveMuestraRadio(m);
      if (vistas.has(clave)) return false;
      vistas.add(clave);
      return true;
    });
  }

  resumen(nivel: number): { incluidas: number; locales: number; huellas: number; tramos: number; compartidas: number } {
    const enNivel = (lista: readonly MuestraRadio[]) => lista.filter(m => m.nivel === nivel);
    const tramos = new Set(
      [...enNivel(this.incluidas), ...enNivel(this.locales), ...enNivel(this.nube.muestras)]
        .map(m => [m.origenId, m.destinoId].sort().join('→'))
    );
    this.huellas ??= muestrasDesdeHuellas(HUELLAS_WIFI, id => this.mapa.obtenerNodoPorId(id)?.nivel ?? null);
    return {
      incluidas: enNivel(this.incluidas).length,
      locales: enNivel(this.locales).length,
      huellas: enNivel(this.huellas).length + enNivel(this.muestrasHuellasNube()).length,
      compartidas: enNivel(this.nube.muestras).length,
      tramos: tramos.size
    };
  }

  agregar(muestras: readonly MuestraRadio[]): boolean {
    const validas = muestras.filter(muestraValida);
    if (!validas.length) return false;
    const siguientes = [...this.locales, ...validas].slice(-this.maximoLocal);
    const guardado = this.guardar(siguientes);
    // Se guarda también en la base de datos para que lo usen todos los teléfonos.
    this.nube.guardarMuestras(validas);
    return guardado;
  }

  borrarTramo(nivel: number, a: string, b: string): number {
    const antes = this.locales.length;
    const siguientes = this.locales.filter(m =>
      !(m.nivel === nivel && ((m.origenId === a && m.destinoId === b) || (m.origenId === b && m.destinoId === a)))
    );
    this.guardar(siguientes);
    return antes - siguientes.length;
  }

  borrarLocales(): void {
    this.guardar([]);
  }

  exportar(): string {
    const mapa: MapaRadio = {
      version: 1,
      actualizado: new Date().toISOString(),
      muestras: this.sinDuplicados([...this.incluidas, ...this.locales, ...this.nube.muestras])
    };
    return JSON.stringify(mapa);
  }

  importar(texto: string): number {
    let datos: unknown;
    try {
      datos = JSON.parse(texto);
    } catch {
      return 0;
    }
    if (!mapaRadioValido(datos)) return 0;
    return this.agregar(datos.muestras) ? datos.muestras.length : 0;
  }

  private guardar(muestras: MuestraRadio[]): boolean {
    try {
      const mapa: MapaRadio = { version: 1, actualizado: new Date().toISOString(), muestras };
      localStorage.setItem(this.clave, JSON.stringify(mapa));
      this.locales = muestras;
      this.version$.next(this.version$.value + 1);
      return true;
    } catch {
      return false;
    }
  }
}
