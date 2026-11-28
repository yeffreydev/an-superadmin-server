import {
  BadRequestException,
  Body,
  Controller,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  Param,
  Patch,
  UseGuards,
} from '@nestjs/common';
import { Pool } from 'pg';
import { appConfig } from '../config';
import { SuperadminGuard } from '../auth/auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthUser } from '../auth/auth.types';

type FieldKind = 'number' | 'text' | 'date' | 'uuid' | 'bool';

interface RecordDef {
  table: string;
  fields: Record<string, FieldKind>;
}

const MONEY_TX: Record<string, FieldKind> = {
  amount: 'number',
  description: 'text',
  date: 'date',
  userId: 'uuid',
};

/**
 * Tables the superadmin may correct directly. The unicas API has no update
 * endpoint for most income/expense transactions, so this edits the row as is
 * (amounts may be negative: they are used to regularize the books).
 */
const RECORDS: Record<string, RecordDef> = {
  'incomes/social-funds': { table: 'SocialFundsIncomes', fields: { ...MONEY_TX, socialFundsId: 'uuid' } },
  'incomes/others': { table: 'OtherIncomes', fields: MONEY_TX },
  withdrawals: { table: 'Withdrawals', fields: MONEY_TX },
  payouts: { table: 'DepositorPayouts', fields: MONEY_TX },
  'expenses/administrative': { table: 'AdministrativeExpenses', fields: MONEY_TX },
  'expenses/dividends': { table: 'Dividends', fields: MONEY_TX },
  'expenses/social-funds': { table: 'SocialFundsExpenses', fields: { ...MONEY_TX, socialFundsId: 'uuid' } },
  'expenses/others': { table: 'OtherExpenses', fields: MONEY_TX },
};

const UUID = /^[0-9a-f-]{36}$/i;

function coerce(kind: FieldKind, key: string, value: unknown): unknown {
  if (value === null) {
    if (key === 'amount' || key === 'date') throw new BadRequestException(`"${key}" es obligatorio`);
    return null;
  }
  switch (kind) {
    case 'number': {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new BadRequestException(`"${key}" debe ser un número`);
      return Math.round(n * 100) / 100;
    }
    case 'text':
      return String(value).slice(0, 500);
    case 'date': {
      const d = new Date(String(value));
      if (isNaN(d.getTime())) throw new BadRequestException(`"${key}" no es una fecha válida`);
      return d;
    }
    case 'uuid':
      if (!UUID.test(String(value))) throw new BadRequestException(`"${key}" no es válido`);
      return String(value);
    case 'bool':
      return Boolean(value);
  }
}

/**
 * Direct corrections of an association's income/expense rows:
 * `PATCH /finance-records/:tenantId/<endpoint>/:id`.
 */
@Controller('finance-records/:tenantId')
@UseGuards(SuperadminGuard)
export class FinanceRecordsController implements OnModuleDestroy {
  private readonly logger = new Logger(FinanceRecordsController.name);
  private readonly pool = new Pool({ connectionString: appConfig.ACAS_DATABASE_URL });

  async onModuleDestroy() {
    await this.pool.end();
  }

  @Patch(':group/:id')
  updateSingle(
    @Param('tenantId') tenantId: string,
    @Param('group') group: string,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
    @CurrentUser() user: AuthUser,
  ) {
    return this.update(tenantId, group, id, body, user);
  }

  @Patch(':group/:sub/:id')
  updateNested(
    @Param('tenantId') tenantId: string,
    @Param('group') group: string,
    @Param('sub') sub: string,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
    @CurrentUser() user: AuthUser,
  ) {
    return this.update(tenantId, `${group}/${sub}`, id, body, user);
  }

  private async update(
    tenantId: string,
    endpoint: string,
    id: string,
    body: Record<string, unknown>,
    user: AuthUser,
  ) {
    const def = RECORDS[endpoint];
    if (!def) throw new BadRequestException(`No se puede editar: ${endpoint}`);
    if (!UUID.test(tenantId)) throw new NotFoundException('Asociación no encontrada');

    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, kind] of Object.entries(def.fields)) {
      if (!(key in (body ?? {}))) continue;
      values.push(coerce(kind, key, body[key]));
      sets.push(`"${key}" = $${values.length}`);
    }
    if (!sets.length) throw new BadRequestException('No hay cambios');
    if (body.amount !== undefined && Number(body.amount) === 0) {
      throw new BadRequestException('El monto no puede ser 0');
    }

    // The member / fund must belong to the same association.
    if (body.userId) {
      const ok = await this.pool.query(`SELECT 1 FROM "User" WHERE id = $1 AND "tenantId" = $2`, [
        body.userId,
        tenantId,
      ]);
      if (!ok.rowCount) throw new BadRequestException('El socio no pertenece a la asociación');
    }
    if (body.socialFundsId) {
      const ok = await this.pool.query(
        `SELECT 1 FROM "SocialFundsType" WHERE id = $1 AND "tenantId" = $2`,
        [body.socialFundsId, tenantId],
      );
      if (!ok.rowCount) throw new BadRequestException('El fondo no pertenece a la asociación');
    }

    values.push(id, tenantId);
    const res = await this.pool.query(
      `UPDATE "${def.table}" SET ${sets.join(', ')}, "updatedAt" = now()
        WHERE id = $${values.length - 1} AND "tenantId" = $${values.length} AND "deletedAt" IS NULL
        RETURNING *`,
      values,
    );
    if (!res.rowCount) throw new NotFoundException('Registro no encontrado');

    this.logger.log(
      `[${user?.email ?? 'superadmin'}] PATCH ${endpoint}/${id} en ${tenantId}: ${JSON.stringify(body)}`,
    );

    const row = res.rows[0];
    const [u, f] = await Promise.all([
      row.userId
        ? this.pool.query(`SELECT id, name, lastname, dni FROM "User" WHERE id = $1`, [row.userId])
        : null,
      row.socialFundsId
        ? this.pool.query(`SELECT id, name FROM "SocialFundsType" WHERE id = $1`, [row.socialFundsId])
        : null,
    ]);
    return { ...row, user: u?.rows[0] ?? null, socialFunds: f?.rows[0] ?? null };
  }
}
