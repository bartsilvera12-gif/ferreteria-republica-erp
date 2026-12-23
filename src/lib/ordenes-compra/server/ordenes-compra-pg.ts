/**
 * PG directo para Órdenes de Compra (OC). Mismo patrón que compras-pg:
 * pool singleton + queries parametrizadas + identifier escape.
 *
 * La OC NO impacta stock. Al "recibir" se delega en insertComprasConImpacto
 * (compras-pg) para crear la compra real y recién ahí mover inventario; luego
 * se marca la OC como 'recibida' con el numero_control de la compra.
 */
import { getChatPostgresPool, quoteSchemaTable } from "@/lib/supabase/chat-pg-pool";
import { assertAllowedChatDataSchema } from "@/lib/supabase/chat-data-schema";
import {
  insertComprasConImpactoTx,
  type CompraHeaderInput,
  type CompraItemInput,
} from "@/lib/compras/server/compras-pg";
import { registrarCompraAuditoria, snapshotCompra } from "@/lib/compras/server/compra-auditoria";

function pool() {
  const p = getChatPostgresPool();
  if (!p) throw new Error("Pool no disponible.");
  return p;
}

export interface OrdenCompraRow {
  id: string;
  empresa_id: string;
  numero_oc: string;
  proveedor_id: string;
  proveedor_nombre: string;
  producto_id: string;
  producto_nombre: string;
  /** Solo lo devuelve getOrdenCompra (via JOIN). En list/insert es undefined. */
  unidad_medida?: string | null;
  cantidad: string | number;
  cantidad_recibida: string | number;
  moneda: string;
  tipo_cambio: string | number;
  costo_unitario_original: string | number;
  costo_unitario: string | number;
  iva_tipo: string;
  subtotal: string | number;
  monto_iva: string | number;
  total: string | number;
  precio_venta: string | number;
  margen_venta: string | number | null;
  tipo_pago: string;
  plazo_dias: number | null;
  estado: string;
  observacion: string | null;
  nro_timbrado: string | null;
  numero_factura: string | null;
  /** YYYY-MM-DD: fecha de la factura del proveedor (si ya se conoce al emitir la OC). */
  fecha_factura: string | null;
  comprobante_url: string | null;
  comprobante_storage_path: string | null;
  comprobante_nombre: string | null;
  comprobante_mime_type: string | null;
  compra_numero_control: string | null;
  recibida_at: string | null;
  cancelada_at: string | null;
  cancelada_motivo: string | null;
  fecha: string;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  usuario_nombre: string | null;
}

const COLS = `
  id, empresa_id, numero_oc, proveedor_id, proveedor_nombre, producto_id, producto_nombre,
  cantidad, cantidad_recibida, moneda, tipo_cambio, costo_unitario_original, costo_unitario,
  iva_tipo, subtotal, monto_iva, total, precio_venta, margen_venta,
  tipo_pago, plazo_dias, estado, observacion,
  nro_timbrado, numero_factura,
  (to_jsonb(ordenes_compra.*) ->> 'fecha_factura') AS fecha_factura,
  comprobante_url, comprobante_storage_path, comprobante_nombre, comprobante_mime_type,
  compra_numero_control, recibida_at, cancelada_at, cancelada_motivo,
  fecha, created_at, updated_at, created_by, usuario_nombre
`;
// fecha_factura se lee vía to_jsonb para no romper la lectura si la migración
// 20261104130000 (columna ordenes_compra.fecha_factura) todavía no se aplicó:
// en ese caso viene null. Las queries que usan COLS no deben aliasar la tabla.

/**
 * Fija la fecha de factura de toda la OC. Solo se ejecuta cuando hay una fecha:
 * sin la migración aplicada, cargar una OC sin fecha sigue funcionando.
 */
async function setFechaFacturaOc(
  client: import("pg").PoolClient,
  t: string,
  empresaId: string,
  numeroOc: string,
  fecha: string | null,
  rows: OrdenCompraRow[]
): Promise<void> {
  if (!fecha) return;
  try {
    await client.query(
      `UPDATE ${t} SET fecha_factura = $3::date WHERE empresa_id = $1::uuid AND numero_oc = $2`,
      [empresaId, numeroOc, fecha]
    );
  } catch (e) {
    if ((e as { code?: string })?.code === "42703") {
      throw new Error("Falta aplicar la migración de fecha de factura en órdenes de compra.");
    }
    throw e;
  }
  for (const r of rows) r.fecha_factura = fecha;
}

export interface OrdenCompraHeaderInput {
  proveedor_id: string;
  proveedor_nombre: string;
  moneda: string;
  tipo_cambio: number;
  tipo_pago: string;
  plazo_dias: number | null;
  observacion: string | null;
  nro_timbrado: string | null;
  numero_factura: string | null;
  fecha_factura: string | null;
  comprobante_url: string | null;
  comprobante_storage_path: string | null;
  comprobante_nombre: string | null;
  comprobante_mime_type: string | null;
  created_by: string | null;
  usuario_nombre: string | null;
}

export interface OrdenCompraItemInput {
  producto_id: string;
  producto_nombre: string;
  cantidad: number;
  costo_unitario_original: number;
  costo_unitario: number;
  iva_tipo: string;
  subtotal: number;
  monto_iva: number;
  total: number;
  precio_venta: number;
  margen_venta: number | null;
}

/** Lista todas las líneas de OC de la empresa (más recientes primero). */
export async function listOrdenesCompra(
  schemaRaw: string,
  empresaId: string
): Promise<OrdenCompraRow[]> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  const t = quoteSchemaTable(schema, "ordenes_compra");
  const { rows } = await pool().query<OrdenCompraRow>(
    `SELECT ${COLS} FROM ${t} WHERE empresa_id = $1::uuid ORDER BY fecha DESC LIMIT 1000`,
    [empresaId]
  );
  return rows;
}

/** Devuelve todas las líneas de una OC por numero_oc. */
export async function getOrdenCompra(
  schemaRaw: string,
  empresaId: string,
  numeroOc: string
): Promise<OrdenCompraRow[]> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  const t = quoteSchemaTable(schema, "ordenes_compra");
  const tProd = quoteSchemaTable(schema, "productos");
  // JOIN a productos solo para traer la unidad de medida (define si la
  // cantidad recibida admite decimales). La OC no la guarda denormalizada.
  const { rows } = await pool().query<OrdenCompraRow>(
    `SELECT oc.*, p.unidad_medida AS unidad_medida
       FROM ${t} oc
       LEFT JOIN ${tProd} p ON p.id = oc.producto_id
      WHERE oc.empresa_id = $1::uuid AND oc.numero_oc = $2
      ORDER BY oc.created_at ASC`,
    [empresaId, numeroOc]
  );
  return rows;
}

/** Próximo OC-XXXXXX leyendo el máximo existente. */
async function nextNumeroOc(
  client: import("pg").PoolClient,
  schema: string,
  empresaId: string
): Promise<string> {
  const t = quoteSchemaTable(schema, "ordenes_compra");
  const { rows } = await client.query<{ maxn: number | null }>(
    `SELECT COALESCE(MAX(
       CASE WHEN numero_oc ~ '^OC-[0-9]+$'
            THEN (substring(numero_oc from 4))::int
            ELSE 0 END
     ), 0) AS maxn
     FROM ${t} WHERE empresa_id = $1::uuid`,
    [empresaId]
  );
  const next = Number(rows[0]?.maxn ?? 0) + 1;
  return `OC-${String(next).padStart(6, "0")}`;
}

export interface OrdenCompraResult {
  numero_oc: string;
  ordenes: OrdenCompraRow[];
}

/** Crea una OC multiproducto (N filas con un único numero_oc). Sin impacto en stock. */
export async function insertOrdenCompra(
  schemaRaw: string,
  empresaId: string,
  header: OrdenCompraHeaderInput,
  items: OrdenCompraItemInput[]
): Promise<OrdenCompraResult> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("La orden de compra no tiene productos.");
  }
  const t = quoteSchemaTable(schema, "ordenes_compra");
  const client = await pool().connect();
  const inserted: OrdenCompraRow[] = [];
  try {
    await client.query("BEGIN");
    const numero = await nextNumeroOc(client, schema, empresaId);
    for (const it of items) {
      const { rows } = await client.query<OrdenCompraRow>(
        `INSERT INTO ${t} (
           empresa_id, numero_oc, proveedor_id, proveedor_nombre, producto_id, producto_nombre,
           cantidad, moneda, tipo_cambio, costo_unitario_original, costo_unitario,
           iva_tipo, subtotal, monto_iva, total, precio_venta, margen_venta,
           tipo_pago, plazo_dias, estado, observacion,
           nro_timbrado, numero_factura,
           comprobante_url, comprobante_storage_path, comprobante_nombre, comprobante_mime_type,
           fecha, created_by, usuario_nombre
         ) VALUES (
           $1::uuid, $2, $3::uuid, $4, $5::uuid, $6,
           $7::numeric, $8, $9::numeric, $10::numeric, $11::numeric,
           $12, $13::numeric, $14::numeric, $15::numeric, $16::numeric, $17::numeric,
           $18, $19::integer, 'pendiente', $20,
           $21, $22,
           $23, $24, $25, $26,
           now(), $27::uuid, $28
         )
         RETURNING ${COLS}`,
        [
          empresaId, numero, header.proveedor_id, header.proveedor_nombre,
          it.producto_id, it.producto_nombre,
          it.cantidad, header.moneda, header.tipo_cambio,
          it.costo_unitario_original, it.costo_unitario,
          it.iva_tipo, it.subtotal, it.monto_iva, it.total, it.precio_venta, it.margen_venta,
          header.tipo_pago, header.plazo_dias, header.observacion,
          header.nro_timbrado, header.numero_factura,
          header.comprobante_url, header.comprobante_storage_path,
          header.comprobante_nombre, header.comprobante_mime_type,
          header.created_by, header.usuario_nombre,
        ]
      );
      inserted.push(rows[0]);
    }
    await setFechaFacturaOc(client, t, empresaId, numero, header.fecha_factura, inserted);
    await client.query("COMMIT");
    return { numero_oc: numero, ordenes: inserted };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => null);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Edita una OC (cabecera + líneas) reemplazando todas sus filas. Solo se permite
 * mientras la orden esté 'pendiente' y NADA recibido (cantidad_recibida = 0 en
 * todas las líneas); si ya hubo recepción, se bloquea para no romper la
 * trazabilidad. Preserva numero_oc, fecha y creador; el comprobante existente se
 * mantiene salvo que se envíe uno nuevo (comprobante_storage_path no nulo).
 */
export async function actualizarOrdenCompra(
  schemaRaw: string,
  empresaId: string,
  numeroOc: string,
  header: OrdenCompraHeaderInput,
  items: OrdenCompraItemInput[]
): Promise<OrdenCompraResult> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("La orden de compra no tiene productos.");
  }
  const t = quoteSchemaTable(schema, "ordenes_compra");
  const client = await pool().connect();
  const inserted: OrdenCompraRow[] = [];
  try {
    await client.query("BEGIN");
    // Bloquear las filas de la OC y validar que se puede editar.
    const existing = await client.query<{
      estado: string; cantidad_recibida: string | number; fecha: string;
      created_by: string | null; usuario_nombre: string | null;
      comprobante_url: string | null; comprobante_storage_path: string | null;
      comprobante_nombre: string | null; comprobante_mime_type: string | null;
    }>(
      `SELECT estado, cantidad_recibida, fecha, created_by, usuario_nombre,
              comprobante_url, comprobante_storage_path, comprobante_nombre, comprobante_mime_type
         FROM ${t}
        WHERE empresa_id = $1::uuid AND numero_oc = $2
        FOR UPDATE`,
      [empresaId, numeroOc]
    );
    if (existing.rows.length === 0) {
      throw new Error("Orden de compra no encontrada.");
    }
    const bloqueada = existing.rows.find(
      (r) => r.estado !== "pendiente" || Number(r.cantidad_recibida) > 0
    );
    if (bloqueada) {
      throw new Error("No se puede editar: la orden ya tiene recepciones o no está pendiente.");
    }
    // Preservar datos originales de la primera fila.
    const orig = existing.rows[0];
    const fechaOrig = orig.fecha;
    const createdByOrig = orig.created_by;
    const usuarioNombreOrig = orig.usuario_nombre;
    // Comprobante: usar el nuevo si vino; si no, conservar el existente.
    const compPath = header.comprobante_storage_path ?? orig.comprobante_storage_path;
    const compUrl = header.comprobante_storage_path ? header.comprobante_url : orig.comprobante_url;
    const compNombre = header.comprobante_storage_path ? header.comprobante_nombre : orig.comprobante_nombre;
    const compMime = header.comprobante_storage_path ? header.comprobante_mime_type : orig.comprobante_mime_type;

    // Snapshot ANTES (auditoría), con todos los datos de las líneas.
    const { rows: antesRows } = await client.query<OrdenCompraRow>(
      `SELECT ${COLS} FROM ${t} WHERE empresa_id = $1::uuid AND numero_oc = $2`,
      [empresaId, numeroOc]
    );
    const antes = snapshotCompra(antesRows);

    await client.query(`DELETE FROM ${t} WHERE empresa_id = $1::uuid AND numero_oc = $2`, [empresaId, numeroOc]);

    for (const it of items) {
      const { rows } = await client.query<OrdenCompraRow>(
        `INSERT INTO ${t} (
           empresa_id, numero_oc, proveedor_id, proveedor_nombre, producto_id, producto_nombre,
           cantidad, moneda, tipo_cambio, costo_unitario_original, costo_unitario,
           iva_tipo, subtotal, monto_iva, total, precio_venta, margen_venta,
           tipo_pago, plazo_dias, estado, observacion,
           nro_timbrado, numero_factura,
           comprobante_url, comprobante_storage_path, comprobante_nombre, comprobante_mime_type,
           fecha, created_by, usuario_nombre
         ) VALUES (
           $1::uuid, $2, $3::uuid, $4, $5::uuid, $6,
           $7::numeric, $8, $9::numeric, $10::numeric, $11::numeric,
           $12, $13::numeric, $14::numeric, $15::numeric, $16::numeric, $17::numeric,
           $18, $19::integer, 'pendiente', $20,
           $21, $22,
           $23, $24, $25, $26,
           $27::timestamptz, $28::uuid, $29
         )
         RETURNING ${COLS}`,
        [
          empresaId, numeroOc, header.proveedor_id, header.proveedor_nombre,
          it.producto_id, it.producto_nombre,
          it.cantidad, header.moneda, header.tipo_cambio,
          it.costo_unitario_original, it.costo_unitario,
          it.iva_tipo, it.subtotal, it.monto_iva, it.total, it.precio_venta, it.margen_venta,
          header.tipo_pago, header.plazo_dias, header.observacion,
          header.nro_timbrado, header.numero_factura,
          compUrl, compPath, compNombre, compMime,
          fechaOrig, createdByOrig, usuarioNombreOrig,
        ]
      );
      inserted.push(rows[0]);
    }
    await setFechaFacturaOc(client, t, empresaId, numeroOc, header.fecha_factura, inserted);
    // Auditoría (atómica: misma transacción). "despues" = líneas resultantes.
    await registrarCompraAuditoria(client, schema, {
      empresaId,
      tipo: "orden_compra",
      documento: numeroOc,
      accion: "editar",
      usuario: { id: header.created_by, nombre: header.usuario_nombre },
      detalle: { antes, despues: snapshotCompra(inserted) },
    });

    await client.query("COMMIT");
    return { numero_oc: numeroOc, ordenes: inserted };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => null);
    throw err;
  } finally {
    client.release();
  }
}

/** Error de eliminación bloqueada de una orden de compra. */
export class OrdenEliminacionBloqueadaError extends Error {
  motivo: "no_encontrada" | "con_recepciones";
  constructor(motivo: "no_encontrada" | "con_recepciones", message: string) {
    super(message);
    this.name = "OrdenEliminacionBloqueadaError";
    this.motivo = motivo;
  }
}

/**
 * Elimina una OC (todas sus líneas) SOLO si está 'pendiente' y NADA recibido
 * (cantidad_recibida = 0 en todas las líneas). Si tuvo cualquier recepción, se
 * bloquea. La eliminación y su registro en la bitácora son ATÓMICOS (misma
 * transacción). Como la OC no impacta stock, borrarla en ese estado es seguro.
 */
export async function eliminarOrdenCompra(
  schemaRaw: string,
  empresaId: string,
  numeroOc: string,
  usuario: { id: string | null; nombre: string | null }
): Promise<{ eliminadas: number }> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  const t = quoteSchemaTable(schema, "ordenes_compra");
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<OrdenCompraRow>(
      `SELECT ${COLS} FROM ${t} WHERE empresa_id = $1::uuid AND numero_oc = $2 FOR UPDATE`,
      [empresaId, numeroOc]
    );
    if (rows.length === 0) {
      throw new OrdenEliminacionBloqueadaError("no_encontrada", "Orden de compra no encontrada.");
    }
    const bloqueada = rows.find((r) => r.estado !== "pendiente" || Number(r.cantidad_recibida) > 0);
    if (bloqueada) {
      throw new OrdenEliminacionBloqueadaError(
        "con_recepciones",
        "No se puede eliminar: la orden ya tiene recepciones o no está pendiente."
      );
    }
    const antes = snapshotCompra(rows);
    await client.query(`DELETE FROM ${t} WHERE empresa_id = $1::uuid AND numero_oc = $2`, [empresaId, numeroOc]);
    await registrarCompraAuditoria(client, schema, {
      empresaId,
      tipo: "orden_compra",
      documento: numeroOc,
      accion: "eliminar",
      usuario,
      detalle: { antes },
    });
    await client.query("COMMIT");
    return { eliminadas: rows.length };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => null);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Cancela una OC (todas sus líneas). Solo mientras esté 'pendiente' (nada
 * recibido todavía) — si ya tiene alguna recepción parcial, no se puede
 * cancelar por acá para no perder la trazabilidad de lo ya comprado/recibido.
 */
export async function cancelarOrdenCompra(
  schemaRaw: string,
  empresaId: string,
  numeroOc: string,
  motivo: string | null
): Promise<number> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  const t = quoteSchemaTable(schema, "ordenes_compra");
  const { rowCount } = await pool().query(
    `UPDATE ${t}
        SET estado = 'cancelada', cancelada_at = now(),
            cancelada_motivo = $3, updated_at = now()
      WHERE empresa_id = $1::uuid AND numero_oc = $2 AND estado = 'pendiente'`,
    [empresaId, numeroOc, (motivo ?? "").trim().slice(0, 500) || null]
  );
  return rowCount ?? 0;
}

function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * IVA incluido (igual criterio que en la creación de la OC/compra): el monto
 * ya contiene el IVA; se desglosa desde adentro. Se usa para recalcular
 * subtotal/monto_iva cuando la cantidad recibida es menor a la pedida.
 */
function desglosarIva(bruto: number, ivaTipo: string): { subtotal: number; monto_iva: number } {
  if (ivaTipo === "exenta") return { subtotal: bruto, monto_iva: 0 };
  const factor = ivaTipo === "5" ? 1.05 : 1.1;
  const subtotal = bruto / factor;
  return { subtotal, monto_iva: bruto - subtotal };
}

/** Se intentó recibir más cantidad que la pendiente sin autorizar el excedente. */
export class ExcedenteRecepcionError extends Error {
  detalle: Array<{ producto_nombre: string; pendiente: number; intentado: number }>;
  constructor(detalle: Array<{ producto_nombre: string; pendiente: number; intentado: number }>) {
    super("Se intentó recibir más cantidad que la pendiente.");
    this.name = "ExcedenteRecepcionError";
    this.detalle = detalle;
  }
}

export interface RecepcionItemInput {
  /** id de la fila de ordenes_compra (línea/producto) que se está recibiendo. */
  ordenItemId: string;
  /** Cantidad recibida EN ESTA recepción (no acumulada). */
  cantidadRecibidaAhora: number;
  observacion?: string | null;
  /**
   * Precio de venta a aplicar al recibir (puede diferir del que quedó guardado
   * en la orden). Si viene, pisa el de la orden; si no, se usa el de la orden.
   */
  precioVenta?: number | null;
  /** Costo unitario real de la factura (si difiere del de la orden). */
  costoUnitario?: number | null;
}

export interface ConfirmarRecepcionParams {
  numeroOc: string;
  nroTimbrado: string;
  numeroFactura: string;
  fechaFactura: string | null;
  tipoPago: string;
  plazoDias: number | null;
  observacionCompra: string | null;
  comprobante: {
    url: string | null;
    storage_path: string | null;
    nombre: string | null;
    mime_type: string | null;
  };
  items: RecepcionItemInput[];
  /** Autoriza explícitamente recibir más de lo pendiente (excedente). */
  permitirExcedente: boolean;
  createdBy: string | null;
  usuarioNombre: string | null;
}

export interface ConfirmarRecepcionResult {
  numero_oc: string;
  numero_control: string;
  estado_oc: "recibida_parcial" | "recibida_total";
  movimiento_warning: string | null;
}

/**
 * Confirma la recepción (parcial o total) de una OC: genera la COMPRA real
 * SOLO con los productos y cantidades efectivamente recibidas (impacta stock
 * solo por eso), acumula `cantidad_recibida` por línea, y deja la OC en
 * 'recibida_parcial' o 'recibida_total' según corresponda. Puede llamarse
 * varias veces sobre la misma OC hasta completar la recepción.
 *
 * Todo en una única transacción: lockea las filas de la OC (FOR UPDATE) para
 * que dos recepciones concurrentes de la misma OC nunca duplican stock ni
 * pisan `cantidad_recibida`.
 */
export async function confirmarRecepcionOrdenCompra(
  schemaRaw: string,
  empresaId: string,
  params: ConfirmarRecepcionParams
): Promise<ConfirmarRecepcionResult> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  const tOC = quoteSchemaTable(schema, "ordenes_compra");
  const client = await pool().connect();
  try {
    await client.query("BEGIN");

    const { rows: filas } = await client.query<OrdenCompraRow>(
      `SELECT ${COLS} FROM ${tOC} WHERE empresa_id = $1::uuid AND numero_oc = $2 FOR UPDATE`,
      [empresaId, params.numeroOc]
    );
    if (filas.length === 0) throw new Error("Orden de compra no encontrada.");
    if (filas.some((f) => f.estado === "cancelada")) {
      throw new Error("La orden de compra está cancelada.");
    }
    if (filas.every((f) => f.estado === "recibida_total")) {
      throw new Error("La orden de compra ya fue recibida por completo.");
    }
    const cab = filas[0];
    const filaPorId = new Map(filas.map((f) => [f.id, f]));

    // Validar ítems recibidos contra la OC (fuente de verdad).
    const excedentes: Array<{ producto_nombre: string; pendiente: number; intentado: number }> = [];
    for (const it of params.items) {
      if (it.cantidadRecibidaAhora <= 0) continue;
      const fila = filaPorId.get(it.ordenItemId);
      if (!fila) throw new Error("Ítem de la orden de compra inválido.");
      if (it.cantidadRecibidaAhora < 0) throw new Error("La cantidad recibida no puede ser negativa.");
      const pendiente = Math.max(0, num(fila.cantidad) - num(fila.cantidad_recibida));
      if (it.cantidadRecibidaAhora > pendiente) {
        excedentes.push({ producto_nombre: fila.producto_nombre, pendiente, intentado: it.cantidadRecibidaAhora });
      }
    }
    if (excedentes.length > 0 && !params.permitirExcedente) {
      throw new ExcedenteRecepcionError(excedentes);
    }

    const itemsARecibir = params.items.filter((it) => it.cantidadRecibidaAhora > 0);
    if (itemsARecibir.length === 0) {
      throw new Error("Debés confirmar al menos un producto recibido.");
    }

    // Compra real: SOLO los productos/cantidades efectivamente recibidas,
    // recalculando subtotal/IVA/total en base a la cantidad recibida ahora.
    const cambiosCosto: Array<{ producto_nombre: string; costo_orden: number; costo_recibido: number }> = [];
    const tcOc = num(cab.tipo_cambio) || 1;
    const compraItems: CompraItemInput[] = itemsARecibir.map((it) => {
      const fila = filaPorId.get(it.ordenItemId)!;
      // Costo real de la factura del proveedor: si vino editado en la recepción
      // pisa al de la orden (solo esta compra; la OC no se modifica).
      const costoOrden = num(fila.costo_unitario);
      const costo =
        it.costoUnitario != null && Number.isFinite(it.costoUnitario) && it.costoUnitario >= 0
          ? num(it.costoUnitario)
          : costoOrden;
      const costoOriginal =
        costo === costoOrden
          ? num(fila.costo_unitario_original)
          : cab.moneda === "USD" ? costo / tcOc : costo;
      if (costo !== costoOrden) {
        cambiosCosto.push({ producto_nombre: fila.producto_nombre, costo_orden: costoOrden, costo_recibido: costo });
      }
      const totalLinea = costo * it.cantidadRecibidaAhora;
      const { subtotal, monto_iva } = desglosarIva(totalLinea, fila.iva_tipo);
      // Precio de venta: el enviado en la recepción pisa al de la orden; si no
      // vino, se usa el de la orden. El margen se recalcula contra el costo real.
      const precioVenta = it.precioVenta != null ? num(it.precioVenta) : num(fila.precio_venta);
      const margenVenta =
        precioVenta > 0 && costo > 0 ? ((precioVenta - costo) / precioVenta) * 100 : null;
      return {
        producto_id: fila.producto_id,
        producto_nombre: fila.producto_nombre,
        cantidad: it.cantidadRecibidaAhora,
        costo_unitario_original: costoOriginal,
        costo_unitario: costo,
        iva_tipo: fila.iva_tipo,
        subtotal: Math.round(subtotal),
        monto_iva: Math.round(monto_iva),
        total: Math.round(totalLinea),
        precio_venta: precioVenta,
        margen_venta: margenVenta,
        orden_compra_item_id: fila.id,
      };
    });

    const header: CompraHeaderInput = {
      proveedor_id: cab.proveedor_id,
      proveedor_nombre: cab.proveedor_nombre,
      moneda: cab.moneda === "USD" ? "USD" : "PYG",
      tipo_cambio: num(cab.tipo_cambio) || 1,
      tipo_pago: params.tipoPago === "credito" ? "credito" : "contado",
      plazo_dias: params.plazoDias,
      nro_timbrado: params.nroTimbrado.trim().toUpperCase(),
      numero_factura: params.numeroFactura.trim(),
      fecha_factura: params.fechaFactura,
      observacion: params.observacionCompra,
      orden_compra_numero: params.numeroOc,
      comprobante_url: params.comprobante.url,
      comprobante_storage_path: params.comprobante.storage_path,
      comprobante_nombre: params.comprobante.nombre,
      comprobante_mime_type: params.comprobante.mime_type,
      created_by: params.createdBy,
      usuario_nombre: params.usuarioNombre,
    };

    const out = await insertComprasConImpactoTx(client, schema, empresaId, header, compraItems);

    // Auditoría: costos modificados al recibir (respecto a los de la OC).
    if (cambiosCosto.length > 0) {
      await registrarCompraAuditoria(client, schema, {
        empresaId,
        tipo: "orden_compra",
        documento: params.numeroOc,
        accion: "editar",
        usuario: { id: params.createdBy, nombre: params.usuarioNombre },
        detalle: {
          motivo: "Costo unitario modificado al recibir la orden de compra",
          numero_control_compra: out.numero_control,
          cambios: cambiosCosto,
        },
      });
    }

    // Acumular cantidad_recibida por línea.
    for (const it of itemsARecibir) {
      await client.query(
        `UPDATE ${tOC} SET cantidad_recibida = cantidad_recibida + $2::numeric, updated_at = now()
          WHERE id = $1::uuid`,
        [it.ordenItemId, it.cantidadRecibidaAhora]
      );
    }

    // Recalcular estado global de la OC con los valores ya actualizados.
    const { rows: actualizadas } = await client.query<{ cantidad: string; cantidad_recibida: string }>(
      `SELECT cantidad, cantidad_recibida FROM ${tOC} WHERE empresa_id = $1::uuid AND numero_oc = $2`,
      [empresaId, params.numeroOc]
    );
    const completa = actualizadas.every((f) => num(f.cantidad_recibida) >= num(f.cantidad));
    const estadoFinal: "recibida_parcial" | "recibida_total" = completa ? "recibida_total" : "recibida_parcial";

    await client.query(
      `UPDATE ${tOC}
          SET estado = $3,
              compra_numero_control = $4,
              recibida_at = CASE WHEN $3 = 'recibida_total' THEN now() ELSE recibida_at END,
              updated_at = now()
        WHERE empresa_id = $1::uuid AND numero_oc = $2`,
      [empresaId, params.numeroOc, estadoFinal, out.numero_control]
    );

    await client.query("COMMIT");
    return {
      numero_oc: params.numeroOc,
      numero_control: out.numero_control,
      estado_oc: estadoFinal,
      movimiento_warning: out.movimiento_warning,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => null);
    throw err;
  } finally {
    client.release();
  }
}
