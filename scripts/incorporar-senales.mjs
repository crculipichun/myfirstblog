// Descarga de Supabase todas las señales Wi-Fi guardadas desde los dispositivos
// y las escribe dentro del código de la app, para que la APK navegue con ellas
// incluso sin conexión:
//   src/assets/mapa-radio/mapa-radio.json          (recorridos y puntos)
//   src/assets/mapa-radio/huellas-capturadas.json  (huellas Wi-Fi por punto)
//
// Uso:  npm run senales:incorporar
// Se ejecuta antes de compilar la APK. Si no hay conexión, deja los archivos como estaban.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const raiz = join(dirname(fileURLToPath(import.meta.url)), '..');
const archivoConfig = join(raiz, 'src/app/config/supabase.config.ts');
const archivoMuestras = join(raiz, 'src/assets/mapa-radio/mapa-radio.json');
const archivoHuellas = join(raiz, 'src/assets/mapa-radio/huellas-capturadas.json');
const MAPA_ID = 'hippocampus-resort';
const PAGINA = 1000;

const config = await readFile(archivoConfig, 'utf8');
const url = process.env.SUPABASE_URL ?? config.match(/SUPABASE_URL\s*=\s*'([^']+)'/)?.[1];
const clave = process.env.SUPABASE_ANON_KEY ?? config.match(/SUPABASE_ANON_KEY\s*=\s*'([^']+)'/)?.[1];

if (!url || !clave) {
  console.error('No se encontró la configuración de Supabase.');
  process.exit(1);
}

async function leerTodo(tabla, columnas) {
  const filas = [];
  for (let desde = 0; ; desde += PAGINA) {
    const respuesta = await fetch(
      `${url}/rest/v1/${tabla}?select=${columnas}&mapa_id=eq.${MAPA_ID}&order=clave`,
      {
        headers: {
          apikey: clave,
          Authorization: `Bearer ${clave}`,
          Range: `${desde}-${desde + PAGINA - 1}`
        }
      }
    );
    if (!respuesta.ok) throw new Error(`${tabla}: HTTP ${respuesta.status} ${await respuesta.text()}`);
    const pagina = await respuesta.json();
    filas.push(...pagina);
    if (pagina.length < PAGINA) return filas;
  }
}

async function leerJson(ruta, porDefecto) {
  try {
    return JSON.parse(await readFile(ruta, 'utf8'));
  } catch {
    return porDefecto;
  }
}

const claveMuestra = m =>
  [m.nivel, m.origenId, m.destinoId, m.fuente, m.timestamp, Number(m.fraccion).toFixed(4)].join('|');

let filas;
try {
  filas = await leerTodo(
    'wifi_lecturas',
    'grupo,tipo,nivel,origen_id,destino_id,nodo_id,nombre,fraccion,fuente,ap,ssid,bssid,frecuencia_mhz,canal,rssi,distancia_m,desviacion_m,usar_para_comparar,rssi_minimo,timestamp_ms,capturado_en'
  );
} catch (error) {
  console.warn(`No se pudieron descargar las señales (${error.message}). Se mantienen las ya incorporadas.`);
  process.exit(0);
}

// Agrupa las filas de wifi_lecturas por captura.
const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
const grupos = new Map();
for (const f of filas) {
  if (!f.grupo) continue;
  if (!grupos.has(f.grupo)) grupos.set(f.grupo, []);
  grupos.get(f.grupo).push(f);
}
const filasMuestras = [];
const filasHuellas = [];
for (const [grupo, lista] of grupos) {
  const f0 = lista[0];
  if (f0.tipo === 'huella') {
    filasHuellas.push({
      id: grupo,
      nodo_id: f0.nodo_id ?? f0.origen_id,
      nombre: f0.nombre ?? f0.nodo_id ?? f0.origen_id,
      tipo: 'registro-local',
      hora: f0.capturado_en ?? new Date(num(f0.timestamp_ms) ?? 0).toISOString(),
      observacion: 'Captura Wi-Fi guardada desde un dispositivo en un punto confirmado.',
      lecturas: lista
        .filter(f => num(f.rssi) !== undefined)
        .map(f => ({
          ssid: f.ssid ?? '',
          bssid: f.bssid ? f.bssid.toLowerCase() : null,
          rssi: num(f.rssi),
          canal: f.canal ?? '—',
          ...(num(f.frecuencia_mhz) !== undefined ? { frecuenciaMhz: num(f.frecuencia_mhz) } : {}),
          ...(num(f.rssi_minimo) !== undefined ? { rssiMinimo: num(f.rssi_minimo) } : {}),
          usarParaComparar: f.usar_para_comparar ?? (num(f.frecuencia_mhz) >= 2400 && num(f.frecuencia_mhz) < 2500 && num(f.rssi) >= -85)
        }))
    });
  } else {
    const lecturas = lista.filter(f => f.ap).map(f => {
      const l = { ap: f.ap };
      if (num(f.rssi) !== undefined) l.rssi = num(f.rssi);
      if (num(f.distancia_m) !== undefined) l.distanciaM = num(f.distancia_m);
      if (num(f.desviacion_m) !== undefined) l.desviacionM = num(f.desviacion_m);
      return l;
    });
    if (lecturas.length && num(f0.nivel) !== undefined && ['escaneo', 'conexion', 'rtt'].includes(f0.fuente)) {
      filasMuestras.push({ ...f0, lecturas });
    }
  }
}

// Mapa de radio: se suman las muestras nuevas a las que ya estaban en el código.
const actualMuestras = await leerJson(archivoMuestras, { version: 1, muestras: [] });
const porClave = new Map((actualMuestras.muestras ?? []).map(m => [claveMuestra(m), m]));
for (const f of filasMuestras) {
  const m = {
    nivel: Number(f.nivel),
    origenId: f.origen_id,
    destinoId: f.destino_id,
    fraccion: Number(f.fraccion),
    fuente: f.fuente,
    timestamp: Number(f.timestamp_ms),
    lecturas: f.lecturas
  };
  if (Array.isArray(m.lecturas) && m.fraccion >= 0 && m.fraccion <= 1) porClave.set(claveMuestra(m), m);
}
const muestras = [...porClave.values()].sort(
  (a, b) => a.nivel - b.nivel || a.origenId.localeCompare(b.origenId) || a.timestamp - b.timestamp
);
await writeFile(
  archivoMuestras,
  JSON.stringify({ version: 1, actualizado: new Date().toISOString(), muestras }, null, 1) + '\n'
);

// Huellas por punto: se conserva la más reciente de cada id.
const actualHuellas = await leerJson(archivoHuellas, { version: 1, huellas: [] });
const porId = new Map((actualHuellas.huellas ?? []).map(h => [h.id, h]));
for (const f of filasHuellas) {
  const h = {
    id: f.id,
    nombre: f.nombre,
    nodoIds: [f.nodo_id],
    hora: f.hora,
    observacion: f.observacion,
    lecturas: f.lecturas,
    ...(f.tipo === 'registro-local' ? { tipo: 'registro-local' } : {})
  };
  const previa = porId.get(h.id);
  if (Array.isArray(h.lecturas) && h.lecturas.length && (!previa || previa.hora <= h.hora)) porId.set(h.id, h);
}
const huellas = [...porId.values()].sort((a, b) => a.nodoIds[0].localeCompare(b.nodoIds[0]) || a.id.localeCompare(b.id));
await writeFile(
  archivoHuellas,
  JSON.stringify({ version: 1, actualizado: new Date().toISOString(), huellas }, null, 1) + '\n'
);

console.log(`Señales incorporadas al código: ${muestras.length} muestras de recorrido y ${huellas.length} huellas Wi-Fi.`);
