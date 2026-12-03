-- Señales Wi-Fi capturadas desde los dispositivos: todo queda en public.wifi_lecturas
-- (una fila por señal leída). La app lee esta misma tabla para navegar.
--
-- Ejecutar una vez en Supabase (SQL Editor). Si wifi_lecturas ya existe, no se
-- borra nada: solo se agregan las columnas que falten.

begin;

create table if not exists public.wifi_lecturas (
  id bigint generated always as identity primary key
);

alter table public.wifi_lecturas
  add column if not exists clave text,                -- identificador único de la señal (evita duplicados)
  add column if not exists grupo text,                -- agrupa las señales de una misma captura
  add column if not exists mapa_id text,
  add column if not exists tipo text,                 -- 'recorrido' | 'punto' | 'huella'
  add column if not exists nivel integer,
  add column if not exists origen_id text,
  add column if not exists destino_id text,
  add column if not exists nodo_id text,
  add column if not exists nombre text,
  add column if not exists fraccion double precision, -- avance dentro del tramo (0 a 1)
  add column if not exists fuente text,               -- 'escaneo' | 'conexion' | 'rtt'
  add column if not exists ap text,                   -- antena normalizada (banda + BSSID)
  add column if not exists ssid text,
  add column if not exists bssid text,
  add column if not exists banda text,
  add column if not exists frecuencia_mhz integer,
  add column if not exists canal text,
  add column if not exists rssi double precision,     -- intensidad en dBm
  add column if not exists distancia_m double precision,
  add column if not exists desviacion_m double precision,
  add column if not exists usar_para_comparar boolean,
  add column if not exists rssi_minimo double precision, -- intensidad mínima elegida al calibrar el punto
  add column if not exists timestamp_ms bigint,
  add column if not exists capturado_en text,
  add column if not exists dispositivo text,
  add column if not exists creado_en timestamptz default now();

create unique index if not exists wifi_lecturas_clave_idx
  on public.wifi_lecturas (clave);

create index if not exists wifi_lecturas_mapa_idx
  on public.wifi_lecturas (mapa_id, nivel, grupo);

alter table public.wifi_lecturas enable row level security;

-- La app usa la clave pública (anon): puede leer y agregar señales, no borrarlas.
drop policy if exists "leer wifi lecturas" on public.wifi_lecturas;
create policy "leer wifi lecturas" on public.wifi_lecturas
  for select to anon, authenticated using (true);

drop policy if exists "agregar wifi lecturas" on public.wifi_lecturas;
create policy "agregar wifi lecturas" on public.wifi_lecturas
  for insert to anon, authenticated with check (true);

grant select, insert on public.wifi_lecturas to anon, authenticated;

commit;
