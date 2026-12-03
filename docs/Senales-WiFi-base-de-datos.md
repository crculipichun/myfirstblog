# Señales Wi-Fi: base de datos y código

Las señales que se capturan desde los teléfonos (recorridos por tramo, capturas en un punto y huellas Wi-Fi) se guardan ahora en tres lugares:

1. **En el teléfono**, como antes (respaldo inmediato).
2. **En Supabase, en la tabla `wifi_lecturas`**: una fila por cada señal leída (punto o tramo, nivel, SSID/BSSID o antena, frecuencia, canal, RSSI en dBm, dispositivo y hora). La app lee esta misma tabla para navegar. Si no hay conexión, quedan en cola y se suben solas al volver la señal. El panel de navegación Wi-Fi muestra el estado y tiene un botón **Sincronizar**.
3. **En el código**, en `src/assets/mapa-radio/mapa-radio.json` y `huellas-capturadas.json`, con `npm run senales:incorporar`. Este paso se ejecuta automáticamente antes de compilar la APK (GitHub Actions y `CREAR-APK-ANDROID.bat`), así que la APK navega con todas las señales aunque no tenga internet.

Al navegar, la app combina las señales del código, de la base de datos (de todos los teléfonos) y del propio teléfono, sin duplicados.

## Cursor automático al terminar una medición

- Al pulsar «Llegué» en un tramo o al terminar la captura de 20 s en un punto, el cursor se ubica en el punto donde terminaste y empieza a moverse solo con las señales recién guardadas (se activa «Seguirme con Wi-Fi»).
- Lo mismo ocurre al guardar las señales de un punto confirmado y al iniciar «Seguir al caminar»: el cursor no avanza por animación, sino a medida que la persona camina, según las señales Wi-Fi que lee el teléfono (y los pasos detectados entre escaneos).

## App aparte: NavInside Calibrador

Cada versión publica dos APK en Releases: `NavInside-Actualizada-debug.apk` (usuarios) y `NavInside-Calibrador-debug.apk` (equipo). El Calibrador se instala aparte y abre directo en la pantalla de recorridos:

1. Elige nivel, **Desde** y **Hasta** (o toca los puntos en el plano). La ruta se dibuja en el plano.
2. Pulsa **Iniciar recorrido** y camina: la app graba sola las intensidades de todas las señales Wi-Fi y el cursor avanza por el plano.
3. Al llegar a cada punto pulsa **Llegué**: el tramo se guarda y empieza solo el siguiente.
4. Al terminar, conviene **grabar el recorrido de vuelta** para tener más mediciones.

Los tramos grabados se suben a `wifi_lecturas` y la app de usuarios los usa para mover el cursor en esos recorridos.
Para grabar muchas mediciones, desactiva en el teléfono «Limitación de búsqueda de Wi-Fi» (Opciones de desarrollador).

## Calibrar un punto con señales elegidas

1. Confirma el punto con «Aquí estoy» (o el QR del lugar).
2. Toca **Calibrar este punto: elegir señales Wi-Fi**. Aparecen las redes detectadas con su intensidad actual.
3. Marca las redes que quieres usar y ajusta la **intensidad mínima** (dBm) de cada una. Por defecto es 5 dB menos que la lectura actual.
4. Toca **Guardar**. Se guarda en el teléfono, en `wifi_lecturas` (columna `rssi_minimo`) y se incorpora al código en la próxima APK.

Desde entonces el cursor **solo se mueve a ese punto cuando todas las redes marcadas llegan con su intensidad mínima o más**; si llegan, el cursor salta a ese punto. Al volver a calibrar el mismo punto, quedan marcadas las redes y mínimos anteriores.

## Puesta en marcha (una sola vez)

1. En Supabase → SQL Editor, ejecutar `supabase/senales-wifi.sql` (agrega a `wifi_lecturas` las columnas que falten, sin borrar nada).
2. Compilar e **instalar la nueva APK encima de la anterior, sin desinstalar**. Al abrirse, sube automáticamente a la base de datos todo lo que el teléfono ya tenía guardado (incluidas las mediciones hechas con la versión anterior).
3. Para dejar las señales en el repositorio: `npm run senales:incorporar` y hacer commit de los dos JSON de `src/assets/mapa-radio/`.

> Si se desinstala la app o se borran sus datos antes de instalar esta versión, las mediciones guardadas solo en ese teléfono se pierden. Como respaldo, usar **Exportar** en el panel Wi-Fi.
