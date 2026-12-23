/**
 * PG directo para Compras. Mismo patron que productos-pg / proveedores-pg:
 * pool singleton + queries parametrizadas + identifier escape.
 *
 * insertCompra realiza la operacion en transaccion:
 *   1) inserta compra con numero_control generado por secuencia local
 *   2) inserta movimiento ENTRADA (origen=compra) con audit
 *   3) actualiza producto.precio_venta + costo_promedio + stock_actual
 */
import { getChatPostgresPool, quoteSchemaTable } from "@/lib/supabase/chat-pg-pool";
import { registrarCompraAuditoria, snapshotCompra } from "./compra-auditoria";
import { assertAllowedChatDataSchema } from "@/lib/supabase/chat-data-schema";
import { escapeIlikeToken, normalizeText, splitTokens } from "@/lib/productos/token-search";

function pool() {
  const p = getChatPostgresPool();
  if (!p) throw new Error("Pool no disponible.");
  return p;
}

/**
 * Upsert best-effort de la relación producto↔proveedor en `proveedor_productos`.
 * - Actualiza `costo_habitual` con el último costo_unitario de la compra.
 * - Marca `es_principal=true` SOLO si el producto aún no tiene un proveedor
 *   principal (respeta el índice parcial único un_principal).
 * - NUNCA toca `marca` (se preserva el valor existente; null si es nueva fila).
 * Se ejecuta dentro de un SAVEPOINT: si falla, no aborta la compra.
 */
async function upsertProveedorProducto(
  client: import("pg").PoolClient,
  tPP: string,
  empresaId: string,
  productoId: string,
  proveedorId: string,
  costoHabitual: number
): Promise<void> {
  if (!proveedorId) return; // sin proveedor no hay relación que mantener
  try {
    await client.query("SAVEPOINT sp_pp");
    await client.query(
      `INSERT INTO ${tPP} (empresa_id, producto_id, proveedor_id, costo_habitual, es_principal, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::numeric,
               NOT EXISTS (SELECT 1 FROM ${tPP} pp
                            WHERE pp.empresa_id = $1::uuid AND pp.producto_id = $2::uuid AND pp.es_principal),
               now())
       ON CONFLICT (empresa_id, producto_id, proveedor_id)
       DO UPDATE SET costo_habitual = EXCLUDED.costo_habitual, updated_at = now()`,
      [empresaId, productoId, proveedorId, costoHabitual]
    );
    await client.query("RELEASE SAVEPOINT sp_pp");
  } catch (e) {
    await client.query("ROLLBACK TO SAVEPOINT sp_pp").catch(() => null);
    console.error("[compras-pg] upsert proveedor_productos fallo (best-effort)", {
      empresaId, productoId, proveedorId,
      message: e instanceof Error ? e.message : String(e),
    });
  }
}

export interface CompraRow {
  id: string;
  empresa_id: string;
  proveedor_id: string;
  proveedor_nombre: string;
  producto_id: string;
  producto_nombre: string;
  /** Solo lo devuelve listCompras (via JOIN); en insert es undefined. */
  unidad_medida?: string | null;
  cantidad: string | number;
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
  nro_timbrado: string;
  numero_factura: string | null;
  fecha_factura: string | null;
  observacion: string | null;
  orden_compra_numero: string | null;
  orden_compra_item_id: string | null;
  numero_control: string;
  estado: string;
  fecha: string;
  comprobante_url: string | null;
  comprobante_storage_path: string | null;
  comprobante_nombre: string | null;
  comprobante_mime_type: string | null;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  usuario_nombre: string | null;
}

const COLS = `
  id, empresa_id, proveedor_id, proveedor_nombre, producto_id, producto_nombre,
  cantidad, moneda, tipo_cambio, costo_unitario_original, costo_unitario,
  iva_tipo, subtotal, monto_iva, total, precio_venta, margen_venta,
  tipo_pago, plazo_dias, nro_timbrado, numero_factura, fecha_factura, observacion,
  orden_compra_numero, orden_compra_item_id,
  numero_control, estado, fecha,
  comprobante_url, comprobante_storage_path, comprobante_nombre, comprobante_mime_type,
  created_at, updated_at, created_by, usuario_nombre
`;

export interface InsertCompraInput {
  proveedor_id: string;
  proveedor_nombre: string;
  producto_id: string;
  producto_nombre: string;
  cantidad: number;
  moneda: string;
  tipo_cambio: number;
  costo_unitario_original: number;
  costo_unitario: number;
  iva_tipo: string;
  subtotal: number;
  monto_iva: number;
  total: number;
  precio_venta: number;
  margen_venta: number | null;
  tipo_pago: string;
  plazo_dias: number | null;
  nro_timbrado: string;
  created_by: string | null;
  usuario_nombre: string | null;
}

export interface ListComprasFilters {
  /** Texto libre por tokens: N.o de control, proveedor, producto, timbrado o N.o de factura. */
  q?: string | null;
  tipoPago?: "contado" | "credito" | null;
  /** YYYY-MM-DD inclusive. */
  desde?: string | null;
  /** YYYY-MM-DD inclusive: se compara contra el dia completo. */
  hasta?: string | null;
  /** Solo compras generadas desde esta orden de compra (N° de OC exacto). */
  ordenCompra?: string | null;
  /** 1-based. */
  page?: number;
  /** Compras (grupos de numero_control) por pagina. `null` = sin paginar, para el export. */
  pageSize?: number | null;
}

export interface ListComprasResult {
  rows: CompraRow[];
  /** Compras (no filas) que cumplen el filtro, ignorando la paginacion. */
  total: number;
  page: number;
  pageSize: number | null;
}

/**
 * Tokens listos para `LIKE ALL`: minusculas, sin acentos y con los comodines
 * del usuario neutralizados. Mismo criterio que `productoMatchesQuery` en el
 * cliente — cada palabra tiene que aparecer, en cualquier orden.
 */
function tokensLikeAll(q: string): string[] | null {
  const tokens = splitTokens(normalizeText(q)).map(escapeIlikeToken).filter(Boolean);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `%${t}%`);
}

/**
 * Si el usuario escribe solo digitos ("95") arma el numero_control canonico
 * COMP-000095, para poder ordenarlo antes que COMP-000950.
 */
function numeroControlExacto(q: string): string | null {
  const soloDigitos = q.trim().replace(/^COMP-/i, "");
  if (!/^\d{1,6}$/.test(soloDigitos)) return null;
  return `COMP-${soloDigitos.padStart(6, "0")}`;
}

const PAGE_SIZE_MAX = 200;

/** Pares acento -> letra base, para que el filtro del server ignore tildes igual que el cliente. */
const ACENTOS_DESDE = "áéíóúüñÁÉÍÓÚÜÑ";
const ACENTOS_HASTA = "aeiouunAEIOUUN";

/**
 * Lista compras con busqueda, filtros y paginacion resueltos en Postgres.
 *
 * Antes traia las ultimas 500 filas y la pantalla filtraba en el navegador: una
 * compra mas vieja que esas 500 no aparecia ni en el listado ni en el export.
 *
 * La unidad de paginacion es la compra (`numero_control`), no la fila: una
 * compra de 8 productos son 8 filas y tiene que venir entera. El CTE elige los
 * numero_control de la pagina y la consulta externa trae todas sus filas.
 */
export async function listCompras(
  schemaRaw: string,
  empresaId: string,
  filters: ListComprasFilters = {}
): Promise<ListComprasResult> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  const t = quoteSchemaTable(schema, "compras");
  const tProd = quoteSchemaTable(schema, "productos");
  const cols = COLS.split(",").map((c) => `c.${c.trim()}`).join(", ");

  const qRaw = filters.q?.trim() ?? "";
  const tokens = qRaw ? tokensLikeAll(qRaw) : null;
  const exacto = qRaw ? numeroControlExacto(qRaw) : null;
  const tipoPago = filters.tipoPago ?? null;
  const desde = filters.desde?.trim() || null;
  const hasta = filters.hasta?.trim() || null;

  const pageSize =
    filters.pageSize === null || filters.pageSize === undefined
      ? null
      : Math.min(Math.max(1, Math.floor(filters.pageSize)), PAGE_SIZE_MAX);
  const page = Math.max(1, Math.floor(filters.page ?? 1));
  const offset = pageSize === null ? 0 : (page - 1) * pageSize;

  /**
   * Orden fijo: los dos argumentos de `translate` van siempre en $7/$8, el
   * filtro por orden de compra en $9, y la paginacion queda al final en
   * $10/$11 para que su ausencia no corra la numeracion del resto.
   */
  const params: unknown[] = [
    empresaId, tokens, tipoPago, desde, hasta, exacto, ACENTOS_DESDE, ACENTOS_HASTA,
    filters.ordenCompra?.trim() || null,
  ];
  if (pageSize !== null) params.push(pageSize, offset);

  const sql = `
    WITH grupo AS (
      SELECT
        c.numero_control,
        MAX(c.fecha) AS fecha_max,
        translate(lower(
          c.numero_control
          || ' ' || COALESCE(MAX(c.proveedor_nombre), '')
          || ' ' || COALESCE(MAX(c.nro_timbrado), '')
          || ' ' || COALESCE(MAX(c.numero_factura), '')
          || ' ' || COALESCE(string_agg(c.producto_nombre, ' '), '')
        ), $7, $8) AS heno
      FROM ${t} c
      WHERE c.empresa_id = $1::uuid
        AND ($3::text IS NULL OR c.tipo_pago = $3)
        AND ($4::date IS NULL OR c.fecha >= $4::date)
        AND ($5::date IS NULL OR c.fecha < ($5::date + INTERVAL '1 day'))
        AND ($9::text IS NULL OR c.orden_compra_numero = $9)
      GROUP BY c.numero_control
    ),
    filtrado AS (
      SELECT * FROM grupo
      WHERE $2::text[] IS NULL OR heno LIKE ALL ($2::text[])
    ),
    pagina AS (
      SELECT numero_control, fecha_max, COUNT(*) OVER() AS total_grupos
      FROM filtrado
      ORDER BY ($6::text IS NOT NULL AND numero_control = $6) DESC, fecha_max DESC, numero_control DESC
      ${pageSize === null ? "" : "LIMIT $10 OFFSET $11"}
    )
    SELECT ${cols}, p.unidad_medida AS unidad_medida, pagina.total_grupos
      FROM ${t} c
      JOIN pagina ON pagina.numero_control = c.numero_control
      LEFT JOIN ${tProd} p ON p.id = c.producto_id
     WHERE c.empresa_id = $1::uuid
     ORDER BY pagina.fecha_max DESC, c.numero_control DESC, c.fecha DESC
  `;

  const { rows } = await pool().query<CompraRow & { total_grupos: string }>(sql, params);

  const total = rows.length > 0 ? Number(rows[0].total_grupos) : 0;
  const limpias = rows.map((r) => {
    const copia: Partial<CompraRow & { total_grupos: string }> = { ...r };
    delete copia.total_grupos;
    return copia as CompraRow;
  });

  return { rows: limpias, total, page, pageSize };
}

/** Genera proximo COMP-XXXXXX leyendo el maximo existente. */
async function nextNumeroControl(
  client: import("pg").PoolClient,
  schema: string,
  empresaId: string
): Promise<string> {
  const t = quoteSchemaTable(schema, "compras");
  const { rows } = await client.query<{ maxn: number | null }>(
    `SELECT COALESCE(MAX(
       CASE WHEN numero_control ~ '^COMP-[0-9]+$'
            THEN (substring(numero_control from 6))::int
            ELSE 0 END
     ), 0) AS maxn
     FROM ${t} WHERE empresa_id = $1::uuid`,
    [empresaId]
  );
  const next = Number(rows[0]?.maxn ?? 0) + 1;
  return `COMP-${String(next).padStart(6, "0")}`;
}

export interface CompraResult {
  compra: CompraRow;
  movimiento_id: string | null;
  movimiento_warning: string | null;
}

/** Cabecera compartida por todas las líneas de una compra multiproducto. */
export interface CompraHeaderInput {
  proveedor_id: string;
  proveedor_nombre: string;
  moneda: string;
  tipo_cambio: number;
  tipo_pago: string;
  plazo_dias: number | null;
  nro_timbrado: string;
  numero_factura: string | null;
  /** Fecha de la factura del proveedor (YYYY-MM-DD). Distinta de `fecha` (registro). */
  fecha_factura?: string | null;
  observacion?: string | null;
  orden_compra_numero: string | null;
  comprobante_url: string | null;
  comprobante_storage_path: string | null;
  comprobante_nombre: string | null;
  comprobante_mime_type: string | null;
  created_by: string | null;
  usuario_nombre: string | null;
}

/** Una línea (producto) de la compra. */
export interface CompraItemInput {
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
  /** Línea exacta de ordenes_compra que esta fila recibe (recepción de OC). */
  orden_compra_item_id?: string | null;
}

export interface ComprasMultiResult {
  numero_control: string;
  compras: CompraRow[];
  movimiento_warning: string | null;
}

/**
 * Núcleo de "insertar compra multiproducto" reutilizable DENTRO de una
 * transacción ya abierta por el caller (ej. confirmarRecepcionOrdenCompra, que
 * necesita lockear filas de ordenes_compra + insertar la compra + actualizar
 * la OC como una sola operación atómica). NO abre ni cierra transacción.
 */
export async function insertComprasConImpactoTx(
  client: import("pg").PoolClient,
  schema: string,
  empresaId: string,
  header: CompraHeaderInput,
  items: CompraItemInput[]
): Promise<ComprasMultiResult> {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("La compra no tiene productos.");
  }
  const tC = quoteSchemaTable(schema, "compras");
  const tM = quoteSchemaTable(schema, "movimientos_inventario");
  const tP = quoteSchemaTable(schema, "productos");
  const tPP = quoteSchemaTable(schema, "proveedor_productos");

  const insertedRows: CompraRow[] = [];
  const warnings: string[] = [];
  const numero = await nextNumeroControl(client, schema, empresaId);

  for (const it of items) {
    const { rows: compraRows } = await client.query<CompraRow>(
      `INSERT INTO ${tC} (
         empresa_id, proveedor_id, proveedor_nombre, producto_id, producto_nombre,
         cantidad, moneda, tipo_cambio, costo_unitario_original, costo_unitario,
         iva_tipo, subtotal, monto_iva, total, precio_venta, margen_venta,
         tipo_pago, plazo_dias, nro_timbrado, numero_factura, fecha_factura, observacion,
         orden_compra_numero, orden_compra_item_id,
         numero_control, estado, fecha,
         comprobante_url, comprobante_storage_path, comprobante_nombre, comprobante_mime_type,
         created_by, usuario_nombre
       ) VALUES (
         $1::uuid, $2::uuid, $3, $4::uuid, $5,
         $6::numeric, $7, $8::numeric, $9::numeric, $10::numeric,
         $11, $12::numeric, $13::numeric, $14::numeric, $15::numeric, $16::numeric,
         $17, $18::integer, $19, $20, $21::date, $22,
         $23, $24::uuid,
         $25, 'registrada', now(),
         $26, $27, $28, $29,
         $30::uuid, $31
       )
       RETURNING ${COLS}`,
      [
        empresaId, header.proveedor_id, header.proveedor_nombre,
        it.producto_id, it.producto_nombre,
        it.cantidad, header.moneda, header.tipo_cambio,
        it.costo_unitario_original, it.costo_unitario,
        it.iva_tipo, it.subtotal, it.monto_iva, it.total, it.precio_venta, it.margen_venta,
        header.tipo_pago, header.plazo_dias, header.nro_timbrado,
        header.numero_factura, header.fecha_factura ?? null, header.observacion ?? null,
        header.orden_compra_numero, it.orden_compra_item_id ?? null,
        numero,
        header.comprobante_url, header.comprobante_storage_path,
        header.comprobante_nombre, header.comprobante_mime_type,
        header.created_by, header.usuario_nombre,
      ]
    );
    insertedRows.push(compraRows[0]);

    // Movimiento ENTRADA por línea (best-effort).
    try {
      await client.query(
        `INSERT INTO ${tM} (
           empresa_id, producto_id, producto_nombre, producto_sku,
           tipo, cantidad, costo_unitario, origen, referencia, fecha,
           created_by, usuario_nombre
         )
         SELECT $1::uuid, $2::uuid, $3, COALESCE(p.sku, ''),
                'ENTRADA', $4::numeric, $5::numeric, 'compra', $6, now(),
                $7::uuid, $8
         FROM ${tP} p WHERE p.id = $2::uuid`,
        [empresaId, it.producto_id, it.producto_nombre, it.cantidad,
         it.costo_unitario, numero, header.created_by, header.usuario_nombre]
      );
    } catch (movErr) {
      const msg = movErr instanceof Error ? movErr.message : String(movErr);
      console.error("[compras-pg] movimiento ENTRADA fallo (multi)", {
        schema, empresaId, numero, producto: it.producto_id, message: msg,
      });
      warnings.push(it.producto_nombre);
    }

    // Actualizar producto: stock + costo_promedio siempre.
    // precio_venta SOLO se actualiza si la compra trae un precio > 0 (productos
    // vendibles). Para materia prima / insumos sin precio (0 o vacío) mantenemos
    // el precio actual: nunca lo pisamos con 0 ni con un valor inventado.
    await client.query(
      `UPDATE ${tP}
          SET stock_actual = stock_actual + $1::numeric,
              costo_promedio = $2::numeric,
              precio_venta = CASE WHEN $3::numeric > 0 THEN $3::numeric ELSE precio_venta END,
              updated_at = now()
        WHERE id = $4::uuid AND empresa_id = $5::uuid`,
      [it.cantidad, it.costo_unitario, it.precio_venta, it.producto_id, empresaId]
    );

    // Mantener relación producto↔proveedor (costo_habitual). No pisa marca.
    await upsertProveedorProducto(
      client, tPP, empresaId, it.producto_id, header.proveedor_id, it.costo_unitario
    );
  }

  return {
    numero_control: numero,
    compras: insertedRows,
    movimiento_warning: warnings.length
      ? `La compra se guardó pero no se registró el movimiento de entrada para: ${warnings.join(", ")}.`
      : null,
  };
}

/**
 * Compra MULTIPRODUCTO (modelo plano): N filas en `compras` que comparten un
 * único `numero_control`. Una sola transacción; por cada ítem inserta la fila,
 * el movimiento ENTRADA y actualiza stock + costo_promedio + precio_venta del
 * producto. Requiere que `numero_control` NO sea único (índice no-único).
 *
 * La compra simple es el caso N=1; el endpoint envuelve el body viejo en items=[…].
 */
export async function insertComprasConImpacto(
  schemaRaw: string,
  empresaId: string,
  header: CompraHeaderInput,
  items: CompraItemInput[]
): Promise<ComprasMultiResult> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const out = await insertComprasConImpactoTx(client, schema, empresaId, header, items);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => null);
    throw err;
  } finally {
    client.release();
  }
}

export async function insertCompraConImpacto(
  schemaRaw: string,
  empresaId: string,
  d: InsertCompraInput
): Promise<CompraResult> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  const tC = quoteSchemaTable(schema, "compras");
  const tM = quoteSchemaTable(schema, "movimientos_inventario");
  const tP = quoteSchemaTable(schema, "productos");
  const tPP = quoteSchemaTable(schema, "proveedor_productos");

  const client = await pool().connect();
  let movimientoId: string | null = null;
  let movimientoWarning: string | null = null;
  try {
    await client.query("BEGIN");

    const numero = await nextNumeroControl(client, schema, empresaId);

    const { rows: compraRows } = await client.query<CompraRow>(
      `INSERT INTO ${tC} (
         empresa_id, proveedor_id, proveedor_nombre, producto_id, producto_nombre,
         cantidad, moneda, tipo_cambio, costo_unitario_original, costo_unitario,
         iva_tipo, subtotal, monto_iva, total, precio_venta, margen_venta,
         tipo_pago, plazo_dias, nro_timbrado, numero_control, estado, fecha,
         created_by, usuario_nombre
       ) VALUES (
         $1::uuid, $2::uuid, $3, $4::uuid, $5,
         $6::numeric, $7, $8::numeric, $9::numeric, $10::numeric,
         $11, $12::numeric, $13::numeric, $14::numeric, $15::numeric, $16::numeric,
         $17, $18::integer, $19, $20, 'registrada', now(),
         $21::uuid, $22
       )
       RETURNING ${COLS}`,
      [
        empresaId,
        d.proveedor_id,
        d.proveedor_nombre,
        d.producto_id,
        d.producto_nombre,
        d.cantidad,
        d.moneda,
        d.tipo_cambio,
        d.costo_unitario_original,
        d.costo_unitario,
        d.iva_tipo,
        d.subtotal,
        d.monto_iva,
        d.total,
        d.precio_venta,
        d.margen_venta,
        d.tipo_pago,
        d.plazo_dias,
        d.nro_timbrado,
        numero,
        d.created_by,
        d.usuario_nombre,
      ]
    );
    const compra = compraRows[0];

    // Movimiento ENTRADA (origen=compra). Best-effort: si falla, la compra
    // queda registrada pero anunciamos warning.
    try {
      const { rows: movRows } = await client.query<{ id: string }>(
        `INSERT INTO ${tM} (
           empresa_id, producto_id, producto_nombre, producto_sku,
           tipo, cantidad, costo_unitario, origen, referencia, fecha,
           created_by, usuario_nombre
         )
         SELECT $1::uuid, $2::uuid, $3, COALESCE(p.sku, ''),
                'ENTRADA', $4::numeric, $5::numeric, 'compra', $6, now(),
                $7::uuid, $8
         FROM ${tP} p WHERE p.id = $2::uuid
         RETURNING id`,
        [
          empresaId,
          d.producto_id,
          d.producto_nombre,
          d.cantidad,
          d.costo_unitario,
          numero,
          d.created_by,
          d.usuario_nombre,
        ]
      );
      movimientoId = movRows[0]?.id ?? null;
    } catch (movErr) {
      const msg = movErr instanceof Error ? movErr.message : String(movErr);
      console.error("[compras-pg] movimiento ENTRADA fallo", {
        schema, empresaId, numero, message: msg,
        code: (movErr as { code?: string })?.code,
        detail: (movErr as { detail?: string })?.detail,
      });
      movimientoWarning =
        "La compra se guardó pero no se pudo registrar el movimiento de entrada en inventario.";
    }

    // Actualizar producto: stock + costo_promedio siempre; precio_venta solo si > 0
    // (no pisamos el precio de insumos / materia prima con 0).
    await client.query(
      `UPDATE ${tP}
          SET stock_actual = stock_actual + $1::numeric,
              costo_promedio = $2::numeric,
              precio_venta = CASE WHEN $3::numeric > 0 THEN $3::numeric ELSE precio_venta END,
              updated_at = now()
        WHERE id = $4::uuid AND empresa_id = $5::uuid`,
      [d.cantidad, d.costo_unitario, d.precio_venta, d.producto_id, empresaId]
    );

    // Mantener relación producto↔proveedor (costo_habitual). No pisa marca.
    await upsertProveedorProducto(
      client, tPP, empresaId, d.producto_id, d.proveedor_id, d.costo_unitario
    );

    await client.query("COMMIT");
    return { compra, movimiento_id: movimientoId, movimiento_warning: movimientoWarning };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => null);
    throw err;
  } finally {
    client.release();
  }
}

// ── Edición de compra ────────────────────────────────────────────────────────

export interface EditarCompraLinea {
  /** Presente = línea existente a modificar. Ausente/null = línea nueva. */
  id?: string | null;
  /** Requeridos si la línea es nueva. */
  producto_id?: string;
  producto_nombre?: string;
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

export interface EditarCompraHeader {
  numero_factura: string | null;
  nro_timbrado: string | null;
  fecha_factura: string | null;
  observacion: string | null;
  /**
   * Condición de pago (opcional): si viene, reemplaza la de toda la compra.
   * La deuda con el proveedor se deriva de tipo_pago='credito', así que pasar
   * a contado una compra que ya tiene pagos registrados se rechaza.
   */
  tipo_pago?: "contado" | "credito" | null;
  plazo_dias?: number | null;
  /** Proveedor (opcional): si viene, reemplaza el proveedor de toda la compra. */
  proveedor_id?: string | null;
  proveedor_nombre?: string | null;
  /** Si viene, se reemplaza el comprobante (imagen/PDF) de toda la compra. */
  comprobante_storage_path?: string | null;
  comprobante_nombre?: string | null;
  comprobante_mime_type?: string | null;
}

export interface EditarCompraResult {
  numero_control: string;
  lineas_actualizadas: number;
  lineas_agregadas: number;
  lineas_eliminadas: number;
  movimientos_generados: number;
  unidades_ajustadas: number;
}

/**
 * Recalcula el estado de las OC afectadas tras ajustar `cantidad_recibida` por
 * la edición/eliminación de una compra derivada. Deja el estado consistente
 * (pendiente / recibida_parcial / recibida_total) y sincroniza `recibida_at` y
 * `compra_numero_control` a la última compra que quede ligada a la OC.
 * `cantidad_recibida` de cada línea ya debe estar actualizada al llamar.
 */
async function recomputarEstadoOrdenes(
  client: import("pg").PoolClient,
  schema: string,
  empresaId: string,
  numerosOc: Iterable<string>
): Promise<void> {
  const tOC = quoteSchemaTable(schema, "ordenes_compra");
  const tC = quoteSchemaTable(schema, "compras");
  for (const numeroOc of numerosOc) {
    if (!numeroOc) continue;
    const { rows: uc } = await client.query<{ numero_control: string }>(
      `SELECT numero_control FROM ${tC}
        WHERE empresa_id = $1::uuid AND orden_compra_numero = $2
        ORDER BY fecha DESC, created_at DESC LIMIT 1`,
      [empresaId, numeroOc]
    );
    const ultNC = uc[0]?.numero_control ?? null;
    await client.query(
      `WITH agg AS (
         SELECT bool_and(cantidad_recibida >= cantidad) AS completa,
                bool_or(cantidad_recibida > 0) AS algo
           FROM ${tOC} WHERE empresa_id = $1::uuid AND numero_oc = $2
       )
       UPDATE ${tOC} oc SET
         estado = CASE WHEN (SELECT completa FROM agg) THEN 'recibida_total'
                       WHEN (SELECT algo FROM agg) THEN 'recibida_parcial'
                       ELSE 'pendiente' END,
         recibida_at = CASE WHEN (SELECT completa FROM agg) THEN COALESCE(oc.recibida_at, now()) ELSE NULL END,
         compra_numero_control = CASE WHEN (SELECT algo FROM agg) THEN $3 ELSE NULL END,
         updated_at = now()
       WHERE oc.empresa_id = $1::uuid AND oc.numero_oc = $2 AND oc.estado <> 'cancelada'`,
      [empresaId, numeroOc, ultNC]
    );
  }
}

/**
 * Corrige una compra ya registrada SIN reescribir la historia: por cada línea
 * cuya cantidad cambia, aplica la diferencia al stock y deja un movimiento
 * NUEVO con origen 'edicion_compra' (el movimiento de la compra original queda
 * intacto). Los datos de la factura (número, timbrado, fecha, observación) se
 * actualizan en todas las filas del `numero_control`.
 *
 * Compras derivadas de una orden de compra: se permiten corregir (cantidades y
 * costos), sincronizando `cantidad_recibida` y el estado de la OC. No se permite
 * cambiar el proveedor (rompería el vínculo con la orden). Se pueden agregar
 * productos nuevos como líneas libres (sin línea de orden): impactan stock,
 * compra y auditoría, pero no alteran lo recibido/pendiente de la OC.
 */
export async function editarCompraConMovimiento(
  schemaRaw: string,
  empresaId: string,
  numeroControl: string,
  header: EditarCompraHeader,
  lineas: EditarCompraLinea[],
  eliminar: string[],
  usuario: { id: string | null; nombre: string | null }
): Promise<EditarCompraResult> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  const tC = quoteSchemaTable(schema, "compras");
  const tM = quoteSchemaTable(schema, "movimientos_inventario");
  const tP = quoteSchemaTable(schema, "productos");
  const tOC = quoteSchemaTable(schema, "ordenes_compra");
  const ref = `Edición de compra ${numeroControl}`;

  const client = await pool().connect();

  /** Ajuste de stock + movimiento 'edicion_compra' por un delta (±). */
  async function ajustar(productoId: string, productoNombre: string, delta: number, costo: number) {
    if (delta === 0) return;
    await client.query(
      `UPDATE ${tP} SET stock_actual = stock_actual + $1::numeric, updated_at = now()
        WHERE id = $2::uuid AND empresa_id = $3::uuid`,
      [delta, productoId, empresaId]
    );
    await client.query(
      `INSERT INTO ${tM} (
         empresa_id, producto_id, producto_nombre, producto_sku,
         tipo, cantidad, costo_unitario, origen, referencia, fecha, created_by, usuario_nombre
       )
       SELECT $1::uuid, $2::uuid, $3, COALESCE(p.sku, ''),
              $4, $5::numeric, $6::numeric, 'edicion_compra', $7, now(), $8::uuid, $9
       FROM ${tP} p WHERE p.id = $2::uuid`,
      [empresaId, productoId, productoNombre, delta > 0 ? "ENTRADA" : "SALIDA",
       Math.abs(delta), costo, ref, usuario.id, usuario.nombre]
    );
  }

  try {
    await client.query("BEGIN");

    const { rows: actuales } = await client.query<CompraRow>(
      `SELECT ${COLS} FROM ${tC}
        WHERE empresa_id = $1::uuid AND numero_control = $2 FOR UPDATE`,
      [empresaId, numeroControl]
    );
    if (actuales.length === 0) throw new Error("Compra no encontrada.");

    // Compras derivadas de una orden de compra: se corrigen sincronizando la OC.
    const numerosOc = new Set(
      actuales.map((r) => r.orden_compra_numero).filter((x): x is string => !!x)
    );
    const esDerivadaOC = numerosOc.size > 0;
    // Líneas nuevas en compra de OC: se permiten como líneas libres (sin orden_compra_item_id);
    // no alteran lo recibido/pendiente de la orden. Misma validación de cantidad/costo que las existentes.
    for (const l of lineas.filter((x) => !x.id)) {
      if (!(Number(l.cantidad) > 0)) throw new Error(`${l.producto_nombre ?? "Producto nuevo"}: la cantidad debe ser mayor a 0.`);
      if (!(Number(l.costo_unitario) > 0)) throw new Error(`${l.producto_nombre ?? "Producto nuevo"}: el costo debe ser mayor a 0.`);
    }
    // Lockear las líneas de las OC afectadas (serializa con recepciones concurrentes).
    if (esDerivadaOC) {
      await client.query(
        `SELECT id FROM ${tOC}
          WHERE empresa_id = $1::uuid AND numero_oc = ANY($2::text[]) FOR UPDATE`,
        [empresaId, [...numerosOc]]
      );
    }

    const cab = actuales[0]; // cabecera compartida (proveedor, moneda, etc.)
    const antes = snapshotCompra(actuales); // snapshot ANTES de tocar nada (auditoría)
    // Proveedor: en compras derivadas de OC no se cambia (rompería el vínculo con la orden).
    const provOverrideId = esDerivadaOC ? null : (header.proveedor_id ?? null);
    const provOverrideNombre = esDerivadaOC ? null : (header.proveedor_nombre ?? null);
    const provIdFinal = provOverrideId ?? cab.proveedor_id;
    const provNombreFinal = provOverrideNombre ?? cab.proveedor_nombre;
    const porId = new Map(actuales.map((r) => [r.id, r]));
    const reemplazos: { de: string; a: string }[] = [];
    let movimientos = 0, unidades = 0, modificadas = 0, agregadas = 0, eliminadas = 0;

    // No permitir vaciar la compra por completo.
    const quedan = actuales.length - eliminar.length + lineas.filter((l) => !l.id).length;
    if (quedan <= 0) throw new Error("La compra debe tener al menos un producto.");

    // ── 1) Eliminar líneas: revierte su stock y borra la fila ──
    for (const id of eliminar) {
      const actual = porId.get(id);
      if (!actual) continue;
      const cant = Number(actual.cantidad) || 0;
      await ajustar(actual.producto_id, actual.producto_nombre, -cant, Number(actual.costo_unitario) || 0);
      if (cant !== 0) { movimientos++; unidades += cant; }
      // Compra derivada de OC: descontar lo recibido de la línea de la orden.
      if (actual.orden_compra_item_id) {
        await client.query(
          `UPDATE ${tOC} SET cantidad_recibida = GREATEST(cantidad_recibida - $1::numeric, 0), updated_at = now()
            WHERE id = $2::uuid AND empresa_id = $3::uuid`,
          [cant, actual.orden_compra_item_id, empresaId]
        );
      }
      await client.query(`DELETE FROM ${tC} WHERE id = $1::uuid AND empresa_id = $2::uuid`, [id, empresaId]);
      eliminadas++;
    }

    // ── 2) Líneas existentes (modificar) y nuevas (agregar) ──
    for (const l of lineas) {
      if (l.id && porId.has(l.id)) {
        // Modificar
        const actual = porId.get(l.id)!;
        let delta = Math.round(((Number(l.cantidad) || 0) - (Number(actual.cantidad) || 0)) * 1e6) / 1e6;
        // Reemplazo de producto: el producto cargado por error se reemplaza por el correcto.
        if (l.producto_id && l.producto_id !== actual.producto_id) {
          const repetido = [...porId.values()].some((r) => r.id !== actual.id && r.producto_id === l.producto_id && !eliminar.includes(r.id));
          if (repetido) throw new Error("El producto nuevo ya está en la compra.");
          const { rows: np } = await client.query<{ nombre: string }>(
            `SELECT nombre FROM ${tP} WHERE id = $1::uuid AND empresa_id = $2::uuid`,
            [l.producto_id, empresaId]
          );
          if (np.length === 0) throw new Error("El producto nuevo no existe.");
          const nombreNuevo = np[0].nombre;
          const cantAnt = Number(actual.cantidad) || 0;
          // Stock: sale del producto anterior y entra al nuevo (movimientos 'edicion_compra').
          await ajustar(actual.producto_id, actual.producto_nombre, -cantAnt, Number(actual.costo_unitario) || 0);
          await ajustar(l.producto_id, nombreNuevo, Number(l.cantidad) || 0, l.costo_unitario);
          if (cantAnt !== 0) { movimientos++; unidades += cantAnt; }
          if ((Number(l.cantidad) || 0) !== 0) { movimientos++; unidades += Number(l.cantidad) || 0; }
          await client.query(
            `UPDATE ${tC} SET producto_id = $1::uuid, producto_nombre = $2, updated_at = now()
              WHERE id = $3::uuid AND empresa_id = $4::uuid`,
            [l.producto_id, nombreNuevo, actual.id, empresaId]
          );
          // Orden de compra: la línea recibida pasa al producto correcto.
          if (actual.orden_compra_item_id) {
            await client.query(
              `UPDATE ${tOC} SET producto_id = $1::uuid, producto_nombre = $2,
                 cantidad_recibida = GREATEST(cantidad_recibida + $3::numeric, 0), updated_at = now()
                WHERE id = $4::uuid AND empresa_id = $5::uuid`,
              [l.producto_id, nombreNuevo, delta, actual.orden_compra_item_id, empresaId]
            );
          }
          reemplazos.push({ de: actual.producto_nombre, a: nombreNuevo });
          actual.producto_id = l.producto_id;
          actual.producto_nombre = nombreNuevo;
          delta = 0;
        }
        await client.query(
          `UPDATE ${tC} SET
             cantidad = $1::numeric, costo_unitario_original = $2::numeric,
             costo_unitario = $3::numeric, iva_tipo = $4,
             subtotal = $5::numeric, monto_iva = $6::numeric, total = $7::numeric,
             precio_venta = $8::numeric, margen_venta = $9::numeric, updated_at = now()
           WHERE id = $10::uuid AND empresa_id = $11::uuid`,
          [l.cantidad, l.costo_unitario_original, l.costo_unitario, l.iva_tipo,
           l.subtotal, l.monto_iva, l.total, l.precio_venta, l.margen_venta, l.id, empresaId]
        );
        if (delta !== 0) {
          await ajustar(actual.producto_id, actual.producto_nombre, delta, l.costo_unitario);
          movimientos++; unidades += Math.abs(delta);
          // Compra derivada de OC: sincronizar la cantidad recibida de la línea de la orden.
          if (actual.orden_compra_item_id) {
            await client.query(
              `UPDATE ${tOC} SET cantidad_recibida = GREATEST(cantidad_recibida + $1::numeric, 0), updated_at = now()
                WHERE id = $2::uuid AND empresa_id = $3::uuid`,
              [delta, actual.orden_compra_item_id, empresaId]
            );
          }
        }
        await client.query(
          `UPDATE ${tP} SET costo_promedio = $1::numeric,
             precio_venta = CASE WHEN $2::numeric > 0 THEN $2::numeric ELSE precio_venta END,
             updated_at = now() WHERE id = $3::uuid AND empresa_id = $4::uuid`,
          [l.costo_unitario, l.precio_venta, actual.producto_id, empresaId]
        );
        modificadas++;
      } else if (!l.id && l.producto_id) {
        // Agregar: nueva fila con la cabecera compartida de la compra.
        await client.query(
          `INSERT INTO ${tC} (
             empresa_id, proveedor_id, proveedor_nombre, producto_id, producto_nombre,
             cantidad, moneda, tipo_cambio, costo_unitario_original, costo_unitario,
             iva_tipo, subtotal, monto_iva, total, precio_venta, margen_venta,
             tipo_pago, plazo_dias, nro_timbrado, numero_factura, fecha_factura, observacion,
             numero_control, estado, fecha, created_by, usuario_nombre, orden_compra_numero
           ) VALUES (
             $1::uuid,$2::uuid,$3,$4::uuid,$5,
             $6::numeric,$7,$8::numeric,$9::numeric,$10::numeric,
             $11,$12::numeric,$13::numeric,$14::numeric,$15::numeric,$16::numeric,
             $17,$18::integer,$19,$20,$21::date,$22,
             $23,'registrada',now(),$24::uuid,$25,$26
           )`,
          [empresaId, provIdFinal, provNombreFinal, l.producto_id, l.producto_nombre ?? "",
           l.cantidad, cab.moneda, cab.tipo_cambio, l.costo_unitario_original, l.costo_unitario,
           l.iva_tipo, l.subtotal, l.monto_iva, l.total, l.precio_venta, l.margen_venta,
           cab.tipo_pago, cab.plazo_dias, header.nro_timbrado, header.numero_factura, header.fecha_factura, header.observacion,
           numeroControl, usuario.id, usuario.nombre, cab.orden_compra_numero ?? null]
        );
        await ajustar(l.producto_id, l.producto_nombre ?? "", Number(l.cantidad) || 0, l.costo_unitario);
        if ((Number(l.cantidad) || 0) !== 0) { movimientos++; unidades += Number(l.cantidad) || 0; }
        await client.query(
          `UPDATE ${tP} SET costo_promedio = $1::numeric,
             precio_venta = CASE WHEN $2::numeric > 0 THEN $2::numeric ELSE precio_venta END,
             updated_at = now() WHERE id = $3::uuid AND empresa_id = $4::uuid`,
          [l.costo_unitario, l.precio_venta, l.producto_id, empresaId]
        );
        agregadas++;
      }
    }

    // ── 3a) Condición de pago (contado / crédito + plazo) ──
    if (header.tipo_pago === "contado" || header.tipo_pago === "credito") {
      if (header.tipo_pago === "contado" && cab.tipo_pago === "credito") {
        const tPag = quoteSchemaTable(schema, "pagos_proveedor");
        const existe = await client.query<{ t: string | null }>(`SELECT to_regclass($1) AS t`, [tPag]);
        if (existe.rows[0]?.t) {
          const pagos = await client.query<{ n: string }>(
            `SELECT count(*) AS n FROM ${tPag}
              WHERE empresa_id = $1::uuid AND numero_control = $2 AND anulado_at IS NULL`,
            [empresaId, numeroControl]
          );
          if (Number(pagos.rows[0]?.n ?? 0) > 0) {
            throw new Error(
              "La compra tiene pagos al proveedor registrados: no se puede pasar a contado. Anulá los pagos primero."
            );
          }
        }
      }
      const plazo = header.tipo_pago === "credito" ? (header.plazo_dias ?? null) : null;
      await client.query(
        `UPDATE ${tC} SET tipo_pago = $1, plazo_dias = $2::integer, updated_at = now()
          WHERE empresa_id = $3::uuid AND numero_control = $4`,
        [header.tipo_pago, plazo, empresaId, numeroControl]
      );
    }

    // ── 3) Datos de factura + proveedor en todas las filas que quedaron ──
    await client.query(
      `UPDATE ${tC} SET numero_factura = $1, nro_timbrado = $2, fecha_factura = $3::date,
         observacion = $4,
         proveedor_id = COALESCE($5::uuid, proveedor_id),
         proveedor_nombre = COALESCE($6, proveedor_nombre),
         updated_at = now()
       WHERE empresa_id = $7::uuid AND numero_control = $8`,
      [header.numero_factura, header.nro_timbrado, header.fecha_factura, header.observacion,
       provOverrideId, provOverrideNombre, empresaId, numeroControl]
    );

    // Compra derivada de OC: recalcular estado/recibida_at de las órdenes afectadas.
    if (esDerivadaOC) await recomputarEstadoOrdenes(client, schema, empresaId, numerosOc);

    // Comprobante nuevo (imagen/PDF): reemplaza el de toda la compra.
    if (header.comprobante_storage_path) {
      await client.query(
        `UPDATE ${tC} SET comprobante_storage_path = $1, comprobante_nombre = $2,
           comprobante_mime_type = $3, updated_at = now()
         WHERE empresa_id = $4::uuid AND numero_control = $5`,
        [header.comprobante_storage_path, header.comprobante_nombre ?? null,
         header.comprobante_mime_type ?? null, empresaId, numeroControl]
      );
    }

    // Auditoría (atómica: dentro de la misma transacción). "despues" = estado final.
    const { rows: finales } = await client.query<CompraRow>(
      `SELECT ${COLS} FROM ${tC} WHERE empresa_id = $1::uuid AND numero_control = $2`,
      [empresaId, numeroControl]
    );
    await registrarCompraAuditoria(client, schema, {
      empresaId,
      tipo: "compra",
      documento: numeroControl,
      accion: "editar",
      usuario,
      detalle: {
        antes,
        despues: snapshotCompra(finales),
        resumen: {
          lineas_actualizadas: modificadas, lineas_agregadas: agregadas, lineas_eliminadas: eliminadas,
          derivada_oc: esDerivadaOC, ordenes: [...numerosOc], productos_reemplazados: reemplazos,
        },
      },
    });

    await client.query("COMMIT");
    return {
      numero_control: numeroControl,
      lineas_actualizadas: modificadas,
      lineas_agregadas: agregadas,
      lineas_eliminadas: eliminadas,
      movimientos_generados: movimientos,
      unidades_ajustadas: unidades,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => null);
    throw err;
  } finally {
    client.release();
  }
}

// ── Eliminación de compra registrada (Fase 3) ────────────────────────────────

/** Bloqueos al eliminar una compra registrada. */
export class CompraEliminacionBloqueadaError extends Error {
  motivo: "no_encontrada" | "derivada_orden";
  constructor(motivo: "no_encontrada" | "derivada_orden", message: string) {
    super(message);
    this.name = "CompraEliminacionBloqueadaError";
    this.motivo = motivo;
  }
}

export interface EliminarCompraResult {
  numero_control: string;
  lineas_eliminadas: number;
  unidades_revertidas: number;
  productos_afectados: number;
  ordenes_afectadas: string[];
}

/**
 * Elimina una compra registrada REVIRTIENDO su impacto, sin reescribir la
 * historia: por cada línea descuenta su stock y deja un movimiento NUEVO
 * SALIDA con origen 'edicion_compra' (el movimiento original de la compra queda
 * intacto). Luego borra las filas y recompone el `costo_promedio` de cada
 * producto al costo de la última compra que quede (si no queda ninguna, se deja
 * como estaba). `precio_venta` no se toca (lo administra el usuario).
 *
 * Reversa segura para compras derivadas de una orden de compra: en vez de un
 * hard-delete que dejaría la orden colgada, descuenta lo recibido de cada línea
 * de la OC (`cantidad_recibida`) y recalcula su estado (puede volver a
 * 'recibida_parcial' o 'pendiente'). Todo atómico (una transacción) + auditoría.
 */
export async function eliminarCompraConReversa(
  schemaRaw: string,
  empresaId: string,
  numeroControl: string,
  usuario: { id: string | null; nombre: string | null }
): Promise<EliminarCompraResult> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  const tC = quoteSchemaTable(schema, "compras");
  const tM = quoteSchemaTable(schema, "movimientos_inventario");
  const tP = quoteSchemaTable(schema, "productos");
  const tOC = quoteSchemaTable(schema, "ordenes_compra");
  const ref = `Eliminación de compra ${numeroControl}`;

  const client = await pool().connect();
  try {
    await client.query("BEGIN");

    const { rows: actuales } = await client.query<CompraRow>(
      `SELECT ${COLS} FROM ${tC}
        WHERE empresa_id = $1::uuid AND numero_control = $2 FOR UPDATE`,
      [empresaId, numeroControl]
    );
    if (actuales.length === 0)
      throw new CompraEliminacionBloqueadaError("no_encontrada", "Compra no encontrada.");

    // Compras derivadas de OC: reversa segura (sincroniza la orden), no hard-delete.
    const numerosOc = new Set(
      actuales.map((r) => r.orden_compra_numero).filter((x): x is string => !!x)
    );
    const esDerivadaOC = numerosOc.size > 0;
    if (esDerivadaOC) {
      await client.query(
        `SELECT id FROM ${tOC}
          WHERE empresa_id = $1::uuid AND numero_oc = ANY($2::text[]) FOR UPDATE`,
        [empresaId, [...numerosOc]]
      );
    }

    const antes = snapshotCompra(actuales); // snapshot ANTES de revertir (auditoría)

    // ── 1) Revertir stock por línea + movimiento SALIDA 'edicion_compra' ──
    let unidades = 0;
    const productos = new Set<string>();
    for (const r of actuales) {
      productos.add(r.producto_id);
      const cant = Number(r.cantidad) || 0;
      // Compra derivada de OC: descontar lo recibido de la línea de la orden.
      if (r.orden_compra_item_id) {
        await client.query(
          `UPDATE ${tOC} SET cantidad_recibida = GREATEST(cantidad_recibida - $1::numeric, 0), updated_at = now()
            WHERE id = $2::uuid AND empresa_id = $3::uuid`,
          [cant, r.orden_compra_item_id, empresaId]
        );
      }
      if (cant === 0) continue;
      await client.query(
        `UPDATE ${tP} SET stock_actual = stock_actual - $1::numeric, updated_at = now()
          WHERE id = $2::uuid AND empresa_id = $3::uuid`,
        [cant, r.producto_id, empresaId]
      );
      await client.query(
        `INSERT INTO ${tM} (
           empresa_id, producto_id, producto_nombre, producto_sku,
           tipo, cantidad, costo_unitario, origen, referencia, fecha, created_by, usuario_nombre
         )
         SELECT $1::uuid, $2::uuid, $3, COALESCE(p.sku, ''),
                'SALIDA', $4::numeric, $5::numeric, 'edicion_compra', $6, now(), $7::uuid, $8
         FROM ${tP} p WHERE p.id = $2::uuid`,
        [empresaId, r.producto_id, r.producto_nombre, cant, Number(r.costo_unitario) || 0, ref, usuario.id, usuario.nombre]
      );
      unidades += cant;
    }

    // ── 2) Borrar las filas de la compra ──
    await client.query(
      `DELETE FROM ${tC} WHERE empresa_id = $1::uuid AND numero_control = $2`,
      [empresaId, numeroControl]
    );

    // ── 3) Recomponer costo_promedio a la última compra que quede por producto ──
    // Si el subselect es vacío (ya no quedan compras del producto) no actualiza:
    // el costo_promedio se deja como estaba.
    for (const productoId of productos) {
      await client.query(
        `UPDATE ${tP} p SET costo_promedio = c.costo_unitario, updated_at = now()
           FROM (
             SELECT costo_unitario FROM ${tC}
              WHERE empresa_id = $1::uuid AND producto_id = $2::uuid
              ORDER BY fecha DESC, created_at DESC
              LIMIT 1
           ) c
          WHERE p.id = $2::uuid AND p.empresa_id = $1::uuid`,
        [empresaId, productoId]
      );
    }

    // ── 4) Compra derivada de OC: recalcular estado de las órdenes afectadas ──
    if (esDerivadaOC) await recomputarEstadoOrdenes(client, schema, empresaId, numerosOc);

    // ── 5) Auditoría (atómica: dentro de la misma transacción) ──
    await registrarCompraAuditoria(client, schema, {
      empresaId,
      tipo: "compra",
      documento: numeroControl,
      accion: "eliminar",
      usuario,
      detalle: {
        antes,
        resumen: {
          lineas_eliminadas: actuales.length, unidades_revertidas: unidades,
          derivada_oc: esDerivadaOC, ordenes: [...numerosOc],
        },
      },
    });

    await client.query("COMMIT");
    return {
      numero_control: numeroControl,
      lineas_eliminadas: actuales.length,
      unidades_revertidas: unidades,
      productos_afectados: productos.size,
      ordenes_afectadas: [...numerosOc],
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => null);
    throw err;
  } finally {
    client.release();
  }
}
