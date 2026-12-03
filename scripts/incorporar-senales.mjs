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
      `${url}/rest/v1/${tabla}?select=${columnas}&mapa_id=eq.${MAPA_ID}&order=id`,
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

let filasMuestras;
let filasHuellas;
try {
  filasMuestras = await leerTodo('muestras_radio', 'nivel,origen_id,destino_id,fraccion,fuente,timestamp_ms,lecturas');
  filasHuellas = await leerTodo('huellas_wifi', 'id,nodo_id,nombre,tipo,hora,observacion,lecturas');
} catch (error) {
  console.warn(`No se pudieron descargar las señales (${error.message}). Se mantienen las ya incorporadas.`);
  process.exit(0);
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
