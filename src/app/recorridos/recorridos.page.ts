import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  inject,
  OnDestroy,
  ViewChild
} from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { IonContent } from '@ionic/angular';
import { Subscription } from 'rxjs';
import { Conexion, Nodo } from '../models/nodo.model';
import { esPasoAccesibleNivel3 } from '../data/rutas-accesibles-nivel-3.data';
import { MapaService } from '../services/mapa.service';
import { MapaRadioService } from '../services/mapa-radio.service';
import { EstadoNavegacionWifi, NavegacionWifiService } from '../services/navegacion-wifi.service';
import { RutaService } from '../services/ruta.service';
import { EstadoSenalesNube, SenalesNubeService } from '../services/senales-nube.service';

type Nivel = 1 | 3 | 4 | 5 | 6;
type Fase = 'eligiendo' | 'grabando' | 'terminado';

interface TramoRecorrido {
  desde: Nodo;
  hasta: Nodo;
  largo: number | null;
  muestras: number;
  estado: 'pendiente' | 'grabando' | 'listo' | 'sin-datos';
}

/**
 * NavInside Calibrador: se elige una ruta en el plano, se camina por ella y la app
 * graba sola la intensidad de las señales Wi-Fi a lo largo de cada tramo. Al pulsar
 * «Llegué» en cada punto, el tramo se guarda (teléfono + wifi_lecturas en Supabase)
 * y queda establecido para que la app de los usuarios ubique el cursor en ese recorrido.
 */
@Component({
  selector: 'app-recorridos',
  standalone: true,
  templateUrl: './recorridos.page.html',
  styleUrls: ['./recorridos.page.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IonContent]
})
export class RecorridosPage implements OnDestroy {
  private readonly mapa = inject(MapaService);
  private readonly rutas = inject(RutaService);
  private readonly wifi = inject(NavegacionWifiService);
  private readonly mapaRadio = inject(MapaRadioService);
  private readonly nube = inject(SenalesNubeService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly cd = inject(ChangeDetectorRef);
  private readonly suscripciones = new Subscription();
  private readonly alMensaje = (e: MessageEvent) => this.recibirMapa(e);
  private reloj: ReturnType<typeof setInterval> | null = null;

  @ViewChild('plano') plano?: ElementRef<HTMLIFrameElement>;

  readonly niveles: Nivel[] = [1, 3, 4, 5, 6];
  nivel: Nivel = 3;
  origen = '';
  destino = '';
  fase: Fase = 'eligiendo';
  tramos: TramoRecorrido[] = [];
  indice = 0;
  inicioTramo = 0;
  pasosInicioTramo = 0;
  segundos = 0;
  mensaje = '';
  urlPlano: SafeResourceUrl;

  estado: EstadoNavegacionWifi;
  estadoNube: EstadoSenalesNube;
  redes: { ssid: string; bssid: string; rssi: number; frecuencia: number; t: number }[] = [];

  private nodos: Nodo[] = [];
  private conexiones: Conexion[] = [];

  constructor() {
    this.urlPlano = this.crearUrlPlano();
    this.estado = this.wifi.obtenerEstado();
    this.estadoNube = this.nube.estado$.value;
    this.suscripciones.add(this.wifi.estado$.subscribe(e => {
      this.estado = e;
      if (e.levantamiento && this.tramos[this.indice]) this.tramos[this.indice].muestras = e.levantamiento.observaciones;
      this.enviarCursor();
      this.cd.markForCheck();
    }));
    this.suscripciones.add(this.wifi.redes$.subscribe(r => { this.redes = r.slice(0, 15); this.cd.markForCheck(); }));
    this.suscripciones.add(this.nube.estado$.subscribe(e => { this.estadoNube = e; this.cd.markForCheck(); }));
    window.addEventListener('message', this.alMensaje);
    this.cargarMapa();
    void this.mapa.cargarMapaDesdeSupabase().then(ok => { if (ok) this.cargarMapa(); });
    void this.nube.sincronizar();
  }

  ngOnDestroy(): void {
    window.removeEventListener('message', this.alMensaje);
    this.suscripciones.unsubscribe();
    this.detenerReloj();
    void this.wifi.cancelarLevantamiento();
  }

  get disponible(): boolean {
    return this.wifi.disponible;
  }

  get lugares(): Nodo[] {
    return this.nodos
      .filter(n => n.nivel === this.nivel && !n.restringido && !esPasoAccesibleNivel3(n.id))
      .sort((a, b) => a.nombre.localeCompare(b.nombre));
  }

  get tramoActual(): TramoRecorrido | null {
    return this.tramos[this.indice] ?? null;
  }

  get escaneoLimitado(): boolean {
    return !!this.estado.diagnostico.capacidades?.scanThrottleEnabled;
  }

  get recorridosEstablecidos(): { a: string; b: string; largo: number; muestras: number }[] {
    return this.wifi.tramosNivel().filter(t => t.muestras > 0);
  }

  get resumenNivel() {
    return this.mapaRadio.resumen(this.nivel);
  }

  nombre(id: string): string {
    return this.nodos.find(n => n.id === id)?.nombre ?? id;
  }

  banda(frecuencia: number): string {
    return frecuencia < 2500 ? '2,4' : frecuencia < 5925 ? '5' : '6';
  }

  barra(rssi: number): number {
    return Math.max(4, Math.min(100, Math.round((rssi + 100) * 1.6)));
  }

  cambiarNivel(valor: string): void {
    if (this.fase === 'grabando') return;
    this.nivel = Number(valor) as Nivel;
    this.origen = '';
    this.destino = '';
    this.tramos = [];
    this.urlPlano = this.crearUrlPlano();
    this.configurarWifi();
  }

  cambiarOrigen(valor: string): void {
    this.origen = valor;
    this.prepararRuta();
  }

  cambiarDestino(valor: string): void {
    this.destino = valor;
    this.prepararRuta();
  }

  /** Paso 1: calcula la ruta entre los dos puntos y la muestra en el plano. */
  prepararRuta(): void {
    this.tramos = [];
    this.indice = 0;
    this.fase = 'eligiendo';
    if (!this.origen || !this.destino || this.origen === this.destino) {
      this.enviarEstadoPlano();
      return;
    }
    const ruta = this.rutas.calcularRuta(this.origen, this.destino).filter(n => n.nivel === this.nivel);
    if (ruta.length < 2) {
      this.mensaje = 'No hay una ruta en este nivel entre esos dos puntos.';
    } else {
      this.mensaje = '';
      this.tramos = ruta.slice(1).map((hasta, i) => {
        const desde = ruta[i];
        const c = this.conexiones.find(x =>
          (x.origen === desde.id && x.destino === hasta.id) || (x.origen === hasta.id && x.destino === desde.id));
        return {
          desde,
          hasta,
          largo: c?.distancia ?? null,
          muestras: 0,
          estado: 'pendiente' as const
        };
      });
    }
    this.configurarWifi();
    this.enviarEstadoPlano();
    this.cd.markForCheck();
  }

  /** Paso 2: empieza a grabar el primer tramo; las intensidades se toman solas mientras caminas. */
  async iniciar(): Promise<void> {
    if (!this.tramos.length) return;
    this.fase = 'grabando';
    this.indice = 0;
    await this.grabarTramo();
  }

  /** «Llegué»: guarda el tramo actual y empieza solo el siguiente. */
  async llegue(): Promise<void> {
    const tramo = this.tramoActual;
    if (!tramo || this.fase !== 'grabando') return;
    this.detenerReloj();
    const guardadas = await this.wifi.finalizarLevantamiento();
    tramo.muestras = guardadas;
    tramo.estado = guardadas ? 'listo' : 'sin-datos';
    this.mensaje = guardadas
      ? `Tramo guardado: ${guardadas} mediciones entre ${tramo.desde.nombre} y ${tramo.hasta.nombre}.`
      : `No llegaron lecturas Wi-Fi en este tramo. Repítelo caminando más lento.`;

    if (this.indice < this.tramos.length - 1) {
      ++this.indice;
      await this.grabarTramo();
    } else {
      this.fase = 'terminado';
      this.wifi.confirmarPosicion(tramo.hasta.id);
      this.mensaje = `Recorrido establecido: ${this.tramos.filter(t => t.estado === 'listo').length} de ${this.tramos.length} tramos guardados. Ya lo pueden usar los usuarios.`;
      void this.nube.subirPendientes();
    }
    this.enviarEstadoPlano();
    this.cd.markForCheck();
  }

  /** Repite el tramo actual (descarta lo grabado en este intento). */
  async repetirTramo(): Promise<void> {
    if (this.fase !== 'grabando') return;
    this.detenerReloj();
    await this.wifi.cancelarLevantamiento();
    await this.grabarTramo();
  }

  async cancelar(): Promise<void> {
    this.detenerReloj();
    await this.wifi.cancelarLevantamiento();
    this.fase = 'eligiendo';
    this.tramos.forEach(t => { if (t.estado === 'grabando') t.estado = 'pendiente'; });
    this.mensaje = 'Grabación cancelada. Los tramos ya guardados se mantienen.';
    this.enviarEstadoPlano();
    this.cd.markForCheck();
  }

  /** Recorrer la misma ruta de vuelta (más mediciones = mejor ubicación). */
  invertir(): void {
    if (this.fase === 'grabando') return;
    [this.origen, this.destino] = [this.destino, this.origen];
    this.prepararRuta();
  }

  sincronizar(): void {
    void this.nube.sincronizar();
  }

  private async grabarTramo(): Promise<void> {
    const tramo = this.tramoActual;
    if (!tramo) return;
    this.configurarWifi();
    const ok = await this.wifi.iniciarLevantamientoTramo(tramo.desde.id, tramo.hasta.id);
    if (!ok) {
      this.fase = 'eligiendo';
      this.mensaje = 'No se pudo grabar: abre esta app en el teléfono Android con Wi-Fi y ubicación activados.';
      this.cd.markForCheck();
      return;
    }
    tramo.estado = 'grabando';
    tramo.muestras = 0;
    this.inicioTramo = Date.now();
    this.pasosInicioTramo = this.estado.diagnostico.pasos;
    this.segundos = 0;
    this.detenerReloj();
    this.reloj = setInterval(() => {
      this.segundos = Math.round((Date.now() - this.inicioTramo) / 1000);
      this.enviarCursor();
      this.cd.markForCheck();
    }, 1000);
    this.mensaje = `Camina a ritmo normal por el centro del pasillo hacia ${tramo.hasta.nombre} y pulsa «Llegué» al estar ahí.`;
    this.enviarEstadoPlano();
    this.cd.markForCheck();
  }

  private detenerReloj(): void {
    if (this.reloj) clearInterval(this.reloj);
    this.reloj = null;
  }

  private cargarMapa(): void {
    const activo = this.mapa.obtenerMapaActivo();
    this.nodos = activo.nodos.filter(n => !n.restringido);
    this.conexiones = this.mapa.obtenerConexionesNavegables();
    this.configurarWifi();
    this.cd.markForCheck();
  }

  private configurarWifi(): void {
    const ruta = this.tramos.length ? [this.tramos[0].desde, ...this.tramos.map(t => t.hasta)] : [];
    this.wifi.configurar(this.nivel, this.nodos, this.conexiones, ruta, this.origen || null);
  }

  private crearUrlPlano(): SafeResourceUrl {
    // Rutas fijas de los planos incluidos en la app.
    return this.sanitizer.bypassSecurityTrustResourceUrl(`assets/mapas/nivel-${this.nivel}-navegacion.html`);
  }

  private recibirMapa(evento: MessageEvent): void {
    if (evento.origin !== window.location.origin || evento.source !== this.plano?.nativeElement.contentWindow) return;
    const datos = evento.data;
    if (!datos || datos.level !== this.nivel) return;
    if (datos.type === 'navinside-map-ready') {
      this.enviarEstadoPlano();
    } else if (datos.type === 'navinside-map-geometry' && Number.isFinite(datos.scaleM) && datos.nodes && datos.lengths) {
      this.wifi.registrarGeometria(this.nivel, { escalaM: datos.scaleM, nodos: datos.nodes, largos: datos.lengths });
    } else if (datos.type === 'navinside-select-destination' && typeof datos.nodeId === 'string' && this.fase !== 'grabando') {
      // Tocar un punto del plano: primero el origen, luego el destino.
      if (!this.origen || (this.origen && this.destino)) { this.origen = datos.nodeId; this.destino = ''; }
      else this.destino = datos.nodeId;
      this.prepararRuta();
    }
  }

  private enviarEstadoPlano(): void {
    const ventana = this.plano?.nativeElement.contentWindow;
    if (!ventana) return;
    const ruta = this.tramos.length ? [this.tramos[0].desde, ...this.tramos.map(t => t.hasta)] : [];
    const actual = this.fase === 'grabando' ? this.tramoActual?.desde.id : this.fase === 'terminado' ? this.destino : this.origen;
    ventana.postMessage({
      type: 'navinside-map-state', level: this.nivel, motionId: 'calibrador',
      route: ruta.map(n => ({ id: n.id, level: n.nivel })), currentId: actual || null,
      originId: this.origen || null, destinationId: this.destino || null,
      legs: this.tramos.map(t => ({ fromId: t.desde.id, toId: t.hasta.id, meters: t.largo })),
      metraje: [], labels: Object.fromEntries(this.nodos.map(n => [n.id, n.nombre])),
      places: this.lugares.map(n => ({ id: n.id, level: n.nivel })), photos: {},
      language: 'es', accessible: false, visible: true, waze: false, instruction: this.instruccionPlano(),
      voiceDurationMs: 0, voiceActive: false, guidanceContext: 'calibrador', guidanceEnabled: false,
      physical: null, orientation: []
    }, window.location.origin);
    this.enviarCursor();
  }

  private instruccionPlano(): string {
    const t = this.tramoActual;
    if (this.fase === 'grabando' && t) return `Grabando señales: camina hacia ${t.hasta.nombre} y pulsa «Llegué».`;
    if (this.fase === 'terminado') return 'Recorrido establecido. Puedes grabar el de vuelta.';
    if (this.tramos.length) return `Ruta lista: ${this.tramos.length} tramo(s). Pulsa «Iniciar recorrido».`;
    return 'Elige el punto de partida y el de llegada.';
  }

  /** Mueve el cursor del plano por el tramo que se está grabando (según los pasos o el tiempo). */
  private enviarCursor(): void {
    const ventana = this.plano?.nativeElement.contentWindow;
    const tramo = this.tramoActual;
    if (!ventana) return;
    if (this.fase !== 'grabando' || !tramo) {
      ventana.postMessage({ type: 'navinside-wifi-position', level: this.nivel, visible: false }, window.location.origin);
      return;
    }
    const largo = tramo.largo && tramo.largo > 0 ? tramo.largo : 10;
    const pasos = this.estado.diagnostico.pasos - this.pasosInicioTramo;
    const metros = this.estado.diagnostico.acelerometro ? pasos * 0.7 : (Date.now() - this.inicioTramo) / 1000;
    ventana.postMessage({
      type: 'navinside-wifi-position', level: this.nivel, visible: true, firm: true,
      fromId: tramo.desde.id, toId: tramo.hasta.id,
      fraction: Math.min(0.97, Math.max(0, metros / largo)),
      uncertaintyMeters: 2, lengthMeters: largo, speed: 1
    }, window.location.origin);
  }
}
