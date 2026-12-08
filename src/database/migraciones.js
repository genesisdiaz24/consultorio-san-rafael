/**
 * Migraciones idempotentes que se ejecutan en CADA arranque del servidor.
 *
 * init-db.js solo crea el esquema la primera vez; estas migraciones agregan
 * tablas/columnas nuevas a bases de datos ya existentes (local y Cloud SQL)
 * sin borrar datos. Cada una se ejecuta UNA vez (queda registrada en
 * schema_migraciones) dentro de una transacción; además son idempotentes
 * (IF NOT EXISTS / ON CONFLICT) por si se aplican sobre una base ya modificada.
 */
const db = require('../config/db');

const MIGRACIONES = [
  {
    nombre: '2026-11-cobertura-ars-farmacia',
    sql: `
      -- Precio de venta por unidad de cada medicamento
      ALTER TABLE medicamentos
        ADD COLUMN IF NOT EXISTS precio_unitario NUMERIC(10, 2) NOT NULL DEFAULT 0.00;

      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_medicamentos_precio_no_negativo') THEN
          ALTER TABLE medicamentos
            ADD CONSTRAINT chk_medicamentos_precio_no_negativo CHECK (precio_unitario >= 0);
        END IF;
      END $$;

      -- Qué ARS cubre cada medicamento y con qué porcentaje
      CREATE TABLE IF NOT EXISTS medicamento_coberturas_ars (
        id SERIAL PRIMARY KEY,
        medicamento_id INTEGER NOT NULL REFERENCES medicamentos(id) ON DELETE CASCADE,
        ars_id INTEGER NOT NULL REFERENCES ars(id) ON DELETE CASCADE,
        porcentaje_cobertura NUMERIC(5, 2) NOT NULL CHECK (porcentaje_cobertura > 0 AND porcentaje_cobertura <= 100),
        activo BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT uq_cobertura_medicamento_ars UNIQUE (medicamento_id, ars_id)
      );
      CREATE INDEX IF NOT EXISTS idx_cobertura_ars ON medicamento_coberturas_ars(ars_id);

      -- Desglose congelado al momento de entregar (no cambia si luego cambian precios o coberturas)
      ALTER TABLE receta_detalles ADD COLUMN IF NOT EXISTS precio_unitario NUMERIC(10, 2);
      ALTER TABLE receta_detalles ADD COLUMN IF NOT EXISTS monto_total NUMERIC(10, 2);
      ALTER TABLE receta_detalles ADD COLUMN IF NOT EXISTS porcentaje_cobertura NUMERIC(5, 2);
      ALTER TABLE receta_detalles ADD COLUMN IF NOT EXISTS monto_cubierto_ars NUMERIC(10, 2);
      ALTER TABLE receta_detalles ADD COLUMN IF NOT EXISTS monto_paciente NUMERIC(10, 2);
      ALTER TABLE receta_detalles ADD COLUMN IF NOT EXISTS ars_cobertura_id INTEGER REFERENCES ars(id) ON DELETE SET NULL;
      ALTER TABLE receta_detalles ADD COLUMN IF NOT EXISTS ars_cobertura_nombre VARCHAR(120);
      ALTER TABLE receta_detalles ADD COLUMN IF NOT EXISTS cobertura_estado VARCHAR(20);
    `,
  },
  {
    nombre: '2026-11-datos-ejemplo-cobertura-farmacia',
    sql: `
      -- Precios de ejemplo (solo si el medicamento aún no tiene precio)
      UPDATE medicamentos m SET precio_unitario = v.precio
      FROM (VALUES
        ('MED-001', 5.00), ('MED-002', 8.00), ('MED-003', 45.00), ('MED-004', 12.00),
        ('MED-005', 10.00), ('MED-006', 18.00), ('MED-007', 9.00), ('MED-008', 60.00),
        ('MED-009', 450.00)
      ) AS v(codigo, precio)
      WHERE m.codigo = v.codigo AND m.precio_unitario = 0;

      -- Coberturas de ejemplo (no se sobrescriben si el administrador ya las cambió)
      INSERT INTO medicamento_coberturas_ars (medicamento_id, ars_id, porcentaje_cobertura)
      SELECT m.id, a.id, v.pct
      FROM (VALUES
        ('MED-001', 'SEN-01', 80), ('MED-002', 'SEN-01', 70), ('MED-003', 'SEN-01', 80),
        ('MED-006', 'SEN-01', 90), ('MED-007', 'SEN-01', 90),
        ('MED-001', 'PRIM-02', 70), ('MED-003', 'PRIM-02', 75), ('MED-004', 'PRIM-02', 60),
        ('MED-006', 'PRIM-02', 80),
        ('MED-002', 'UNI-04', 60), ('MED-005', 'UNI-04', 50), ('MED-009', 'UNI-04', 70)
      ) AS v(med_codigo, ars_codigo, pct)
      INNER JOIN medicamentos m ON m.codigo = v.med_codigo
      INNER JOIN ars a ON a.codigo = v.ars_codigo
      ON CONFLICT (medicamento_id, ars_id) DO NOTHING;
    `,
  },
  {
    nombre: '2026-11-consultas-medico',
    sql: `
      -- Médico que atendió la consulta. Los médicos son usuarios con rol MEDICO;
      -- el diseño admite varios médicos aunque hoy el consultorio tenga uno solo.
      ALTER TABLE consultas ADD COLUMN IF NOT EXISTS medico_id INTEGER;

      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_consultas_medico') THEN
          -- RESTRICT: no se puede borrar un médico con consultas (los usuarios se desactivan, no se borran)
          ALTER TABLE consultas
            ADD CONSTRAINT fk_consultas_medico FOREIGN KEY (medico_id) REFERENCES usuarios(id) ON DELETE RESTRICT;
        END IF;
      END $$;

      CREATE INDEX IF NOT EXISTS idx_consultas_medico ON consultas(medico_id);

      -- La clave foránea apunta a usuarios: este trigger garantiza que sea un usuario con rol MEDICO
      CREATE OR REPLACE FUNCTION validar_medico_consulta() RETURNS trigger AS $fn$
      BEGIN
        IF NEW.medico_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM usuarios WHERE id = NEW.medico_id AND rol = 'MEDICO') THEN
          RAISE EXCEPTION 'El usuario % no tiene rol MEDICO y no puede figurar como médico de una consulta', NEW.medico_id
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END
      $fn$ LANGUAGE plpgsql;

      DROP TRIGGER IF EXISTS trg_validar_medico_consulta ON consultas;
      CREATE TRIGGER trg_validar_medico_consulta
        BEFORE INSERT OR UPDATE OF medico_id ON consultas
        FOR EACH ROW EXECUTE FUNCTION validar_medico_consulta();

      -- Consultas existentes → Dr. Rafael Morales (usuario "medico"; si no existe, el primer médico registrado)
      UPDATE consultas c SET medico_id = m.id
      FROM (
        SELECT id FROM usuarios WHERE rol = 'MEDICO'
        ORDER BY (usuario = 'medico') DESC, id ASC LIMIT 1
      ) m
      WHERE c.medico_id IS NULL;
    `,
  },
  {
    nombre: '2026-11-consultas-metodo-pago',
    sql: `
      -- Antes el método de pago solo se mostraba en el mensaje de confirmación y se perdía.
      -- Cobros anteriores a este cambio quedan con método NULL ("no registrado").
      ALTER TABLE consultas ADD COLUMN IF NOT EXISTS metodo_pago VARCHAR(40);
      ALTER TABLE consultas ADD COLUMN IF NOT EXISTS fecha_pago TIMESTAMP;

      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_consultas_metodo_pago') THEN
          ALTER TABLE consultas ADD CONSTRAINT chk_consultas_metodo_pago
            CHECK (metodo_pago IS NULL OR metodo_pago IN ('Efectivo', 'Tarjeta de Débito / Crédito', 'Transferencia Bancaria', 'PayPal'));
        END IF;
      END $$;
    `,
  },
  {
    nombre: '2026-11-cuadre-facturado-ars-paciente',
    sql: `
      -- Regla: Facturado = Cubierto por la ARS + Paciente. Antes el copago fijo del tarifario se cobraba
      -- ENCIMA de la parte no cubierta y el paciente quedaba debiendo más de lo facturado.
      -- Se conserva lo que cubre la ARS y se recalcula lo del paciente.
      UPDATE consultas SET valor_cubierto_ars = valor_total WHERE valor_cubierto_ars > valor_total;
      UPDATE consultas SET diferencia_paciente = valor_total - valor_cubierto_ars
      WHERE diferencia_paciente <> valor_total - valor_cubierto_ars;

      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_consultas_cuadre') THEN
          ALTER TABLE consultas ADD CONSTRAINT chk_consultas_cuadre
            CHECK (valor_total = valor_cubierto_ars + diferencia_paciente);
        END IF;
      END $$;
    `,
  },
  {
    nombre: '2026-11-citas-sin-motivo-clinico',
    sql: `
      -- La secretaria ya no registra el motivo de la cita (información clínica):
      -- el motivo lo anota el médico en la consulta. Las citas existentes conservan su motivo.
      ALTER TABLE citas ALTER COLUMN motivo DROP NOT NULL;
    `,
  },
  {
    nombre: '2026-11-panel-medico-historial-recetas',
    sql: `
      -- Datos clínicos del encabezado del historial (opcionales: si faltan se muestra "No registrado")
      ALTER TABLE pacientes ADD COLUMN IF NOT EXISTS tipo_sangre VARCHAR(5);
      ALTER TABLE pacientes ADD COLUMN IF NOT EXISTS medicamentos_actuales TEXT;
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_pacientes_tipo_sangre') THEN
          ALTER TABLE pacientes ADD CONSTRAINT chk_pacientes_tipo_sangre
            CHECK (tipo_sangre IS NULL OR tipo_sangre IN ('A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'));
        END IF;
      END $$;

      -- Momento en que el médico abre la atención de una cita en sala ("En consulta" en la Agenda de Hoy).
      -- No cambia el estado de la cita que usan los demás roles.
      ALTER TABLE citas ADD COLUMN IF NOT EXISTS atencion_iniciada_en TIMESTAMP;

      -- Códigos de receta estandarizados REC-AAAA-0000, consecutivos por año de emisión (hora de RD).
      -- No se borra ninguna receta: solo cambia el código. El Kardex guardaba el código en su texto.
      CREATE TEMP TABLE mapa_recetas ON COMMIT DROP AS
      SELECT id, codigo_receta AS viejo,
             'REC-' || anio || '-' || LPAD(ROW_NUMBER() OVER (PARTITION BY anio ORDER BY fecha_emision, id)::text, 4, '0') AS nuevo
      FROM (
        SELECT id, codigo_receta, fecha_emision,
               EXTRACT(YEAR FROM (fecha_emision::timestamptz AT TIME ZONE 'America/Santo_Domingo'))::int AS anio
        FROM recetas
      ) t;

      UPDATE recetas SET codigo_receta = 'TMP-' || id;
      UPDATE recetas r SET codigo_receta = m.nuevo FROM mapa_recetas m WHERE m.id = r.id;
      UPDATE farmacia_movimientos fm
         SET motivo = REPLACE(fm.motivo, 'receta ' || m.viejo || ' ', 'receta ' || m.nuevo || ' ')
        FROM mapa_recetas m
       WHERE m.viejo <> m.nuevo AND fm.motivo LIKE '%receta ' || m.viejo || ' %';
    `,
  },
  {
    nombre: '2026-11-cedulas-con-guiones',
    sql: `
      -- Cédulas (11 dígitos) al formato 000-0000000-0. Solo tipo "Cédula" (pasaportes no se tocan).
      -- Si el formato resultante ya existe en otro paciente (registro duplicado), esa fila no se cambia.
      UPDATE pacientes p
         SET identificacion = f.formateada
        FROM (
          SELECT id,
                 SUBSTRING(d FROM 1 FOR 3) || '-' || SUBSTRING(d FROM 4 FOR 7) || '-' || SUBSTRING(d FROM 11 FOR 1) AS formateada
          FROM (SELECT id, REGEXP_REPLACE(identificacion, '[^0-9]', '', 'g') AS d, identificacion, tipo_documento FROM pacientes) t
          WHERE COALESCE(tipo_documento, 'Cédula') = 'Cédula'
            AND LENGTH(d) = 11
            AND identificacion ~ '^[0-9 .-]+$'
        ) f
       WHERE p.id = f.id
         AND p.identificacion <> f.formateada
         AND NOT EXISTS (SELECT 1 FROM pacientes o WHERE o.identificacion = f.formateada AND o.id <> p.id);
    `,
  },
  {
    nombre: '2026-11-farmacia-movimientos-usuario-lote',
    sql: `
      -- Quién hizo cada movimiento y, en las entradas, el lote recibido y su vencimiento.
      -- Los movimientos anteriores quedan sin usuario ("No registrado"): no se inventa quién los hizo.
      ALTER TABLE farmacia_movimientos ADD COLUMN IF NOT EXISTS usuario_id INTEGER REFERENCES usuarios(id) ON DELETE SET NULL;
      ALTER TABLE farmacia_movimientos ADD COLUMN IF NOT EXISTS lote VARCHAR(50);
      ALTER TABLE farmacia_movimientos ADD COLUMN IF NOT EXISTS lote_vencimiento DATE;
      CREATE INDEX IF NOT EXISTS idx_farmacia_mov_fecha ON farmacia_movimientos(fecha);

      -- Lotes inconsistentes ("LOT-AGOTADO" o vacío) → código real LOT-AAAA-NNN (año de alta y id del medicamento)
      UPDATE medicamentos
         SET lote = 'LOT-' || EXTRACT(YEAR FROM COALESCE(created_at, CURRENT_TIMESTAMP))::int || '-' || LPAD(id::text, 3, '0')
       WHERE lote IS NULL OR TRIM(lote) = '' OR UPPER(lote) LIKE '%AGOTADO%';
    `,
  },
  {
    nombre: '2026-12-trazabilidad-y-2fa',
    sql: `
      -- Verificación en 2 pasos (TOTP / Google Authenticator), opcional por usuario
      ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS totp_secreto TEXT;                 -- clave cifrada (AES-256-GCM)
      ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS totp_activo BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS totp_activado_en TIMESTAMP;
      ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS totp_ultimo_paso BIGINT;            -- evita reutilizar un código
      ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS totp_codigos_respaldo JSONB NOT NULL DEFAULT '[]'::jsonb; -- solo hashes

      -- Trazabilidad: quién hizo qué, cuándo, desde dónde y con qué resultado
      CREATE TABLE IF NOT EXISTS auditoria (
        id BIGSERIAL PRIMARY KEY,
        fecha TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        -- Sin ON DELETE: un usuario con historial no se puede borrar (en el sistema se desactiva)
        usuario_id INTEGER REFERENCES usuarios(id),
        usuario_nombre VARCHAR(150),
        rol VARCHAR(30),
        accion VARCHAR(40) NOT NULL,
        modulo VARCHAR(40) NOT NULL,
        descripcion TEXT NOT NULL,
        entidad VARCHAR(40),
        entidad_id VARCHAR(60),
        resultado VARCHAR(20) NOT NULL DEFAULT 'EXITO' CHECK (resultado IN ('EXITO', 'RECHAZADO', 'DENEGADO', 'ERROR')),
        metodo VARCHAR(10),
        ruta TEXT,
        estado_http INTEGER,
        ip VARCHAR(64),
        agente TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_auditoria_fecha ON auditoria(fecha DESC);
      CREATE INDEX IF NOT EXISTS idx_auditoria_usuario ON auditoria(usuario_id, fecha DESC);
      CREATE INDEX IF NOT EXISTS idx_auditoria_modulo ON auditoria(modulo, fecha DESC);
      CREATE INDEX IF NOT EXISTS idx_auditoria_entidad ON auditoria(entidad, entidad_id);

      -- Bitácora inalterable: no se puede modificar ni borrar un registro de trazabilidad
      CREATE OR REPLACE FUNCTION auditoria_inmutable() RETURNS trigger AS $fn$
      BEGIN
        RAISE EXCEPTION 'La bitácora de trazabilidad no se puede modificar ni borrar' USING ERRCODE = 'insufficient_privilege';
      END
      $fn$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS trg_auditoria_inmutable ON auditoria;
      CREATE TRIGGER trg_auditoria_inmutable BEFORE UPDATE OR DELETE ON auditoria
        FOR EACH ROW EXECUTE FUNCTION auditoria_inmutable();
    `,
  },
  {
    // Trazabilidad con detalle del cambio: motivo y valor anterior → nuevo (p. ej. stock 50 → 48)
    nombre: '2026-12-auditoria-detalle-cambios',
    sql: `
      ALTER TABLE auditoria ADD COLUMN IF NOT EXISTS motivo TEXT;
      ALTER TABLE auditoria ADD COLUMN IF NOT EXISTS valor_anterior TEXT;
      ALTER TABLE auditoria ADD COLUMN IF NOT EXISTS valor_nuevo TEXT;
    `,
  },
  {
    // Módulo de Respaldo: historial de backups .sql (manuales, automáticos diarios y restauraciones)
    nombre: '2026-12-respaldos',
    sql: `
      CREATE TABLE IF NOT EXISTS respaldos (
        id SERIAL PRIMARY KEY,
        fecha TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        tipo VARCHAR(20) NOT NULL CHECK (tipo IN ('MANUAL', 'AUTOMATICO', 'PRE_RESTAURACION', 'RESTAURACION')),
        usuario_id INTEGER REFERENCES usuarios(id),
        usuario_nombre VARCHAR(150),
        archivo VARCHAR(200),
        ubicacion TEXT,                       -- gs://bucket/objeto o ruta local
        tamano_bytes BIGINT,
        sha256 CHAR(64),
        estado VARCHAR(10) NOT NULL DEFAULT 'EN_CURSO' CHECK (estado IN ('EN_CURSO', 'EXITO', 'ERROR')),
        error TEXT,
        duracion_ms INTEGER,
        ip VARCHAR(64),
        disponible BOOLEAN NOT NULL DEFAULT false, -- el archivo sigue guardado y se puede descargar
        restaurado_desde INTEGER                   -- en una restauración: el respaldo que se aplicó
      );
      CREATE INDEX IF NOT EXISTS idx_respaldos_fecha ON respaldos(fecha DESC);
      CREATE INDEX IF NOT EXISTS idx_respaldos_sha ON respaldos(sha256);
    `,
  },
  {
    // Sala de espera: estado "No atendido" (el paciente se retiró o la espera quedó abierta al terminar el día)
    nombre: '2026-12-citas-no-atendido',
    sql: `
      DO $$
      DECLARE r RECORD;
      BEGIN
        FOR r IN SELECT conname FROM pg_constraint
                 WHERE conrelid = 'citas'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%estado%'
        LOOP
          EXECUTE format('ALTER TABLE citas DROP CONSTRAINT %I', r.conname);
        END LOOP;
      END $$;
      ALTER TABLE citas ADD CONSTRAINT citas_estado_check
        CHECK (estado IN ('Programada', 'Confirmada', 'En sala de espera', 'Atendida', 'Cancelada', 'No atendido'));
      ALTER TABLE citas ADD COLUMN IF NOT EXISTS retiro_en TIMESTAMP;            -- cuándo se cerró la espera
      ALTER TABLE citas ADD COLUMN IF NOT EXISTS retiro_motivo VARCHAR(250);     -- por qué no fue atendido
      ALTER TABLE citas ADD COLUMN IF NOT EXISTS retiro_automatico BOOLEAN NOT NULL DEFAULT false;
    `,
  },
];

async function ejecutarMigraciones() {
  await db.pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migraciones (
      nombre VARCHAR(120) PRIMARY KEY,
      aplicada_en TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  const { rows } = await db.pool.query('SELECT nombre FROM schema_migraciones');
  const aplicadas = new Set(rows.map((r) => r.nombre));

  let nuevas = 0;
  for (const m of MIGRACIONES) {
    if (aplicadas.has(m.nombre)) continue;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(m.sql);
      await client.query('INSERT INTO schema_migraciones (nombre) VALUES ($1) ON CONFLICT DO NOTHING', [m.nombre]);
      await client.query('COMMIT');
      nuevas++;
      console.log(`✔ Migración aplicada: ${m.nombre}`);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`⚠️ Migración "${m.nombre}" falló: ${error.message}`);
      throw error;
    } finally {
      client.release();
    }
  }
  if (nuevas === 0) console.log('✔ Base de datos al día (sin migraciones pendientes).');
}

module.exports = { ejecutarMigraciones, MIGRACIONES };
