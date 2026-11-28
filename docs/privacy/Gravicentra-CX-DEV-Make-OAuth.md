# Aviso de privacidad del cliente de recuperación de Gravicentra CX DEV

El operador de Gravicentra CX identificado en Guatemala como **T&A Consultores C.A.** solicita este cliente para su organización de Make **AyS - TyA**. El cliente tiene una finalidad específica: supervisar una ventana autorizada de publicación en desarrollo y detener el lector de hojas de ruta si se interrumpe la supervisión o se alcanza una condición de cierre.

## Qué información utiliza

El cliente consulta en Make si están activos el lector de desarrollo y el escritor de pruebas, si el lector tiene ejecuciones en curso o pendientes, los metadatos de consumo de sus ejecuciones y el saldo y estado de la organización. Con estos datos decide si debe cerrar la admisión y comprueba el resultado. El cliente carece de funciones para abrir hojas de ruta, consultar expedientes, leer mensajes o descargar contenidos de negocio.

## Qué permite la autorización

Make solicita permisos para consultar la organización y los escenarios y para administrar escenarios. Este último permiso es necesario porque Make lo exige para detener el lector. Dentro del cliente, la única operación que cambia el estado de un escenario es detener el lector de desarrollo designado. Después consulta de nuevo su estado y sus pendientes.

## Custodia y cierre

La autorización se tramita ante Make. El cliente utiliza PKCE y entrega el código de autorización cifrado para la ejecución de recuperación correspondiente en Google Cloud. Esa ejecución procesa las credenciales de acceso y renovación. Los comprobantes técnicos contienen identificadores, estados, plazos, consumo y resultados de verificación. El cliente excluye los códigos y tokens de esos comprobantes, de la aplicación visible y del repositorio.

El procedimiento permite usar la credencial durante un máximo de 60 minutos. Al cierre exige revocar ante Make las credenciales de acceso y renovación, comprobar que han dejado de servir, deshabilitar la versión temporal que contiene el código cifrado y retirar su permiso de acceso. La deshabilitación restringe el acceso a la versión almacenada. Los registros y comprobantes de supervisión se conservan para verificar la publicación y su recuperación. El cliente no fija un plazo automático de eliminación para esos comprobantes. Make y Google Cloud intervienen como proveedores técnicos.

Los comprobantes sin credenciales se conservan para comprobar y auditar la publicación. El almacenamiento actual no establece un plazo de eliminación automática para esos comprobantes. Al deshabilitar la versión temporal se impide su uso, aunque su contenido cifrado puede permanecer almacenado hasta su eliminación. El plazo de 60 minutos se aplica al uso por el ejecutor.

## Contacto

Para consultar el uso de estos datos o solicitar la revisión del acceso, la revocación de la autorización o la eliminación de información que corresponda, escriba al buzón compartido **finanzasyadmin@aysseguros.com**.
