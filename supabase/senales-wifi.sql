-- Señales Wi-Fi capturadas desde los dispositivos.
-- Ejecutar una vez en Supabase (SQL Editor) antes de usar la nueva versión de la app.
-- Todas las capturas de todos los teléfonos quedan aquí y la app las descarga para navegar.

begin;

-- Muestras del mapa de radio: recorridos por tramo y capturas en un punto.
create table if not exists public.muestras_radio (
  id bigint generated always as identity primary key,
  clave text not null unique,                 -- evita duplicados al reintentar una subida
  mapa_id text not null references public.mapas (id) on delete cascade,
  nivel integer not null,
  origen_id text not null,
  destino_id text not null,
  fraccion double precision not null check (fraccion >= 0 and fraccion <= 1),
  fuente text not null check (fuente in ('escaneo', 'conexion', 'rtt')),
  timestamp_ms bigint not null,
  lecturas jsonb not null,                    -- [{ ap, rssi?, distanciaM?, desviacionM? }]
  dispositivo text not null,
  creado_en timestamptz not null default now()
);

create index if not exists muestras_radio_mapa_nivel_idx
  on public.muestras_radio (mapa_id, nivel);

-- Huellas Wi-Fi tomadas en un punto confirmado (botón "guardar huella Wi-Fi").
create table if not exists public.huellas_wifi (
  id text primary key,                        -- '<tipo>:<nodo>@<dispositivo>'
  mapa_id text not null references public.mapas (id) on delete cascade,
  nodo_id text not null,
  nombre text not null,
  tipo text,
  hora text not null,
  observacion text not null,
  lecturas jsonb not null,                    -- [{ ssid, bssid, rssi, canal, frecuenciaMhz?, usarParaComparar? }]
  dispositivo text not null,
  actualizado_en timestamptz not null default now()
);

create index if not exists huellas_wifi_mapa_idx
  on public.huellas_wifi (mapa_id, nodo_id);

-- Tabla wifi_lecturas: una fila por cada señal leída (recorridos, puntos y huellas).
-- Si la tabla ya existe, solo se agregan las columnas que falten; no se borra nada.
create table if not exists public.wifi_lecturas (
  id bigint generated always as identity primary key
);

alter table public.wifi_lecturas
  add column if not exists clave text,
  add column if not exists mapa_id text,
  add column if not exists tipo text,              -- 'recorrido' | 'punto' | 'huella'
  add column if not exists nivel integer,
  add column if not exists origen_id text,
  add column if not exists destino_id text,
  add column if not exists nodo_id text,
  add column if not exists fraccion double precision,
  add column if not exists fuente text,            -- 'escaneo' | 'conexion' | 'rtt'
  add column if not exists ap text,                -- antena normalizada (banda + BSSID)
  add column if not exists ssid text,
  add column if not exists bssid text,
  add column if not exists banda text,
  add column if not exists frecuencia_mhz integer,
  add column if not exists canal text,
  add column if not exists rssi double precision,  -- intensidad en dBm
  add column if not exists distancia_m double precision,
  add column if not exists timestamp_ms bigint,
  add column if not exists capturado_en text,
  add column if not exists dispositivo text,
  add column if not exists creado_en timestamptz default now();

create unique index if not exists wifi_lecturas_clave_idx
  on public.wifi_lecturas (clave);

create index if not exists wifi_lecturas_mapa_nivel_idx
  on public.wifi_lecturas (mapa_id, nivel);

alter table public.wifi_lecturas enable row level security;

drop policy if exists "leer wifi lecturas" on public.wifi_lecturas;
create policy "leer wifi lecturas" on public.wifi_lecturas
  for select to anon, authenticated using (true);

drop policy if exists "agregar wifi lecturas" on public.wifi_lecturas;
create policy "agregar wifi lecturas" on public.wifi_lecturas
  for insert to anon, authenticated with check (true);

grant select, insert on public.wifi_lecturas to anon, authenticated;

alter table public.muestras_radio enable row level security;
alter table public.huellas_wifi enable row level security;

-- La app usa la clave pública (anon): puede leer y agregar señales, no borrarlas.
drop policy if exists "leer muestras radio" on public.muestras_radio;
create policy "leer muestras radio" on public.muestras_radio
  for select to anon, authenticated using (true);

drop policy if exists "agregar muestras radio" on public.muestras_radio;
create policy "agregar muestras radio" on public.muestras_radio
  for insert to anon, authenticated with check (true);

drop policy if exists "leer huellas wifi" on public.huellas_wifi;
create policy "leer huellas wifi" on public.huellas_wifi
  for select to anon, authenticated using (true);

drop policy if exists "agregar huellas wifi" on public.huellas_wifi;
create policy "agregar huellas wifi" on public.huellas_wifi
  for insert to anon, authenticated with check (true);

drop policy if exists "actualizar huellas wifi" on public.huellas_wifi;
create policy "actualizar huellas wifi" on public.huellas_wifi
  for update to anon, authenticated using (true) with check (true);

grant select, insert on public.muestras_radio to anon, authenticated;
grant select, insert, update on public.huellas_wifi to anon, authenticated;

commit;
