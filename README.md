# Duelo de Sílabas

Juego para que niños aprendan a leer y escribir en español:

- Escuchan una sílaba y la arrastran al dibujo que empieza con ella (3 oportunidades por palabra).
- Arman la palabra completa con sílabas revueltas.
- Trazan la sílaba con el dedo sobre doble raya.
- Cada acierto destapa una pieza de un rompecabezas; al terminar eligen premio (gato o memorama).
- 90 palabras en 3 niveles, perfiles por niño y reporte para papás.

Es una sola página estática (`index.html`), sin servidor. El progreso se guarda en el navegador de cada dispositivo.
El modo en línea entre dos tabletas solo funciona dentro de Claude; en esta versión aparece como no disponible.

Voces generadas con [Piper](https://github.com/rhasspy/piper): es_MX-claude-high (Apache-2.0), es_MX-ald-medium (dominio público) y es_AR-daniela-high, entrenado con OpenSLR 61 (CC BY-SA 4.0).

## Juego en línea

`server.js` es un relevo por WebSocket (servicio web en Render) que conecta a los niños que escriben el mismo código.
No guarda nada: cada sala vive en memoria mientras haya alguien conectado, y solo acepta conexiones desde el sitio del juego.
Dentro de Claude el juego usa la sala de Claude y no contacta este servidor.

## Mundo de Bloques (`/bloques/`)

Juego de construir con bloques en 3D, para tableta y computadora, donde varios niños entran al mismo mundo con un código.
`bloques/index.html` es el juego (three.js), `bloques/world.js` genera el terreno (lo usan el navegador y el servidor)
y `bloques-server.js` atiende los mundos en la ruta `/bloques` del mismo servidor: recibe cada bloque puesto o quitado,
mueve a los animalitos y guarda cada mundo en Postgres (`DATABASE_URL`). Sin base de datos usa un archivo (`DATA_FILE`) o memoria.
No hay chat: los jugadores solo ven el nombre y el color de los demás.
