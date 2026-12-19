-- Cambios de estructura aplicados por el Agente IA (ticket #1192, ferreteria-republica-erp). Ya están en la base.

-- Permitir marcar la cuenta por cobrar como anulada al anular una venta a crédito facturada.
alter table ferreteriarepublica.cuentas_por_cobrar drop constraint cuentas_por_cobrar_estado_check, add constraint cuentas_por_cobrar_estado_check check (estado = any (array['pendiente'::text,'parcial'::text,'pagado'::text,'vencido'::text,'anulado'::text,'anulada'::text]));
