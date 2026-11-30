# Google Sheet ⇄ panel en vivo (dos sentidos)

- **Sheet → panel**: cargás, cambiás o borrás un pedido en el Sheet y en ~10 segundos se ve en el admin.
- **Panel → Sheet**: crear, editar, marcar hecho/pago/entregado o borrar un pedido en el admin lo escribe en el Sheet al instante, con los desplegables en color (Si verde / No rojo).
- Hecho = se hizo · Pago = pagado · última columna = "Entregado". Iguales en los dos lados.
- **Analytics → panel**: cada hora el mismo script trae visitas, clicks y pedidos armados en la web desde GA4 (pestaña Tráfico).

## Cómo funciona
1. El Apps Script (`apps-script.gs`) manda todos los pedidos a `admin.burole.com.ar/api/sheet` con cada cambio (y cada 5 min por las dudas).
2. El panel escribe en el Sheet llamando a la app web del mismo script (`doPost`). Si el Sheet no responde, el cambio no se guarda y el panel avisa: así nunca quedan distintos.
3. El panel consulta cada 5 segundos si hubo cambios (lee una sola fila) y se actualiza solo.

Los clientes, tareas y ajustes viven solo en el panel. Por seguridad, si el Sheet llega vacío no se borra nada.

## Egresos (pestaña Costos del panel)
- Pestaña **Egresos** del mismo Sheet: `Fecha | Gastos Mensuales | Egreso | Cantidad | Precio Unitario` y una fila **Total** al final.
- Lo que Belu carga en Costos del panel se escribe en la primera fila libre (si no hay, agrega una antes del Total y ajusta la suma).
- Lo que se carga a mano en el Sheet aparece en el panel en segundos. Borrar desde el panel vacía la fila (las fórmulas quedan).
- El precio unitario lo sigue calculando la fórmula del Sheet; el panel solo manda el total pagado y la cantidad.

## Formato de la hoja
Usa el Sheet **Burole General**, pestaña **Clientes Estado**, tal como está hoy. No hace falta cambiar nada:

`Fecha Pedido | Clientes | Fecha Entrega | Telefono | Pedido | Unidades | $$ | $$ Total | Hecho | Pago | (Entregado, sin título)`

- Una fila por producto. Las filas con la misma Fecha Pedido + Cliente + Fecha Entrega se juntan en un solo pedido.
- Pedido: nombre del producto igual que en Ajustes del panel (tildes y mayúsculas no importan).
- Hecho / Pago: "Si" o "No". Última columna: "Entregado" o vacía. El teléfono va a la ficha del cliente.
- El panel usa el precio de la columna $$ de cada fila (si no hay, el de Ajustes).
- Las filas que escribe el panel copian formato y desplegables de la primera fila de pedidos (no borrar el formato de esa fila).

## Instalación (una vez)
1. Cloudflare › burole-admin › Settings › Variables and Secrets › secreto `SHEET_TOKEN` (la clave larga).
2. En el Sheet Burole General: Extensiones › Apps Script › pegar `apps-script.gs` › Guardar.
3. ⚙️ Configuración del proyecto › Propiedades del script › `SHEET_TOKEN` con la misma clave.
4. Elegir la función `instalar` › Ejecutar › aceptar permisos.
5. Implementar › Nueva implementación › tipo **App web** › Ejecutar como: **Yo** · Quién tiene acceso: **Cualquier usuario** › Implementar. Copiar la URL (termina en `/exec`) y ponerla en `SHEET_WEBAPP_URL` de `admin/wrangler.jsonc`.

6. Analytics: en el editor, Servicios › + › **Google Analytics Data API** › Agregar, y otra vez Servicios › + › **Google Analytics Admin API** › Agregar. Volver a ejecutar `instalar` (pide permiso de Analytics). La propiedad de G-X8E5VR962N se encuentra sola (si falla, cargar su número en Propiedades del script › `GA_PROPERTY`).
   - La cuenta de Google que ejecuta `instalar` tiene que tener acceso (Lector o más) a la propiedad de GA4.

Si después cambiás el script, usá Implementar › Gestionar implementaciones › editar › Versión nueva, así la URL no cambia.
