/**
 * debt_records 表数据访问层及按人借还汇总。
 * 借还往来独立存放，不计入月/年消费与收入。
 */
import type {
  DebtDirection,
  DebtPersonSummary,
  DebtPoolSummary,
  DebtRecordDTO,
  DebtSummaryResponse,
} from '../../shared/types';
import { nowIso } from '../utils/time';

export interface DebtRecordRow {
  id: string;
  person: string;
  direction: DebtDirection;
  amount_cents: number;
  currency: string;
  occurred_at: string;
  payment: string;
  remark: string;
  created_at: string;
  updated_at: string;
}

export type NewDebtRecord = Omit<DebtRecordDTO, 'createdAt' | 'updatedAt'>;

export function debtRowToDTO(r: DebtRecordRow): DebtRecordDTO {
  return {
    id: r.id,
    person: r.person,
    direction: r.direction,
    amountCents: r.amount_cents,
    currency: r.currency,
    occurredAt: r.occurred_at,
    payment: r.payment,
    remark: r.remark,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function aggregateDebtPeople(records: readonly DebtRecordDTO[]): {
  summary: DebtPoolSummary;
  people: DebtPersonSummary[];
} {
  const byPerson = new Map<string, DebtPersonSummary>();
  for (const r of records) {
    const key = r.person.trim() || '未命名对象';
    let entry = byPerson.get(key);
    if (!entry) {
      entry = {
        person: key,
        netCents: 0,
        lendCents: 0,
        repayCents: 0,
        borrowCents: 0,
        returnCents: 0,
        count: 0,
        lastAt: r.occurredAt,
      };
      byPerson.set(key, entry);
    }
    if (r.direction === 'lend') {
      entry.lendCents += r.amountCents;
      entry.netCents += r.amountCents;
    } else if (r.direction === 'repay') {
      entry.repayCents += r.amountCents;
      entry.netCents -= r.amountCents;
    } else if (r.direction === 'borrow') {
      entry.borrowCents += r.amountCents;
      entry.netCents -= r.amountCents;
    } else if (r.direction === 'return') {
      entry.returnCents += r.amountCents;
      entry.netCents += r.amountCents;
    }
    entry.count += 1;
    if (r.occurredAt > entry.lastAt) entry.lastAt = r.occurredAt;
  }

  const people = [...byPerson.values()].sort((a, b) => {
    const aActive = a.netCents !== 0 ? 1 : 0;
    const bActive = b.netCents !== 0 ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    if (Math.abs(a.netCents) !== Math.abs(b.netCents)) return Math.abs(b.netCents) - Math.abs(a.netCents);
    return b.lastAt.localeCompare(a.lastAt);
  });

  let receivableCents = 0;
  let payableCents = 0;
  let activePeopleCount = 0;
  for (const p of people) {
    if (p.netCents > 0) {
      receivableCents += p.netCents;
      activePeopleCount += 1;
    } else if (p.netCents < 0) {
      payableCents += -p.netCents;
      activePeopleCount += 1;
    }
  }
  return {
    summary: { receivableCents, payableCents, activePeopleCount },
    people,
  };
}

export interface DebtPersonAggRow {
  person: string;
  lend_cents: number;
  repay_cents: number;
  borrow_cents: number;
  return_cents: number;
  cnt: number;
  last_at: string;
}

/** 将 SQL GROUP BY 全量聚合行组装为排序后的按人汇总与总览 */
export function buildDebtSummaryFromAggRows(rows: readonly DebtPersonAggRow[]): {
  summary: DebtPoolSummary;
  people: DebtPersonSummary[];
} {
  const people: DebtPersonSummary[] = rows.map((r) => {
    const lendCents = Number(r.lend_cents ?? 0);
    const repayCents = Number(r.repay_cents ?? 0);
    const borrowCents = Number(r.borrow_cents ?? 0);
    const returnCents = Number(r.return_cents ?? 0);
    return {
      person: String(r.person ?? '').trim() || '未命名对象',
      netCents: lendCents - repayCents - borrowCents + returnCents,
      lendCents,
      repayCents,
      borrowCents,
      returnCents,
      count: Number(r.cnt ?? 0),
      lastAt: String(r.last_at ?? ''),
    };
  });

  people.sort((a, b) => {
    const aActive = a.netCents !== 0 ? 1 : 0;
    const bActive = b.netCents !== 0 ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    if (Math.abs(a.netCents) !== Math.abs(b.netCents)) return Math.abs(b.netCents) - Math.abs(a.netCents);
    return b.lastAt.localeCompare(a.lastAt);
  });

  let receivableCents = 0;
  let payableCents = 0;
  let activePeopleCount = 0;
  for (const p of people) {
    if (p.netCents > 0) {
      receivableCents += p.netCents;
      activePeopleCount += 1;
    } else if (p.netCents < 0) {
      payableCents += -p.netCents;
      activePeopleCount += 1;
    }
  }
  return {
    summary: { receivableCents, payableCents, activePeopleCount },
    people,
  };
}

export async function getDebtPoolSummary(db: D1Database): Promise<DebtPoolSummary> {
  const { results } = await db
    .prepare(
      `SELECT COALESCE(NULLIF(TRIM(person), ''), '未命名对象') AS person,
         SUM(CASE WHEN direction IN ('lend', 'return') THEN amount_cents ELSE -amount_cents END) AS net_cents
       FROM debt_records
       GROUP BY COALESCE(NULLIF(TRIM(person), ''), '未命名对象')`,
    )
    .all<{ person: string; net_cents: number }>();
  let receivableCents = 0;
  let payableCents = 0;
  let activePeopleCount = 0;
  for (const r of results) {
    const net = Number(r.net_cents ?? 0);
    if (net > 0) {
      receivableCents += net;
      activePeopleCount += 1;
    } else if (net < 0) {
      payableCents += -net;
      activePeopleCount += 1;
    }
  }
  return { receivableCents, payableCents, activePeopleCount };
}

/** 全量 SQL GROUP BY 聚合按人余额（不受明细 limit 截断影响），同时按倒序返回最新 limit 条流水 */
export async function getDebtSummary(db: D1Database, limit = 300): Promise<DebtSummaryResponse> {
  const [aggRes, listRes] = await db.batch<DebtPersonAggRow | DebtRecordRow>([
    db.prepare(
      `SELECT
         COALESCE(NULLIF(TRIM(person), ''), '未命名对象') AS person,
         COALESCE(SUM(CASE WHEN direction = 'lend' THEN amount_cents ELSE 0 END), 0) AS lend_cents,
         COALESCE(SUM(CASE WHEN direction = 'repay' THEN amount_cents ELSE 0 END), 0) AS repay_cents,
         COALESCE(SUM(CASE WHEN direction = 'borrow' THEN amount_cents ELSE 0 END), 0) AS borrow_cents,
         COALESCE(SUM(CASE WHEN direction = 'return' THEN amount_cents ELSE 0 END), 0) AS return_cents,
         COUNT(*) AS cnt,
         MAX(occurred_at) AS last_at
       FROM debt_records
       GROUP BY COALESCE(NULLIF(TRIM(person), ''), '未命名对象')`,
    ),
    db
      .prepare('SELECT * FROM debt_records ORDER BY occurred_at DESC, created_at DESC LIMIT ?')
      .bind(limit),
  ]);
  const aggRows = (aggRes?.results ?? []) as DebtPersonAggRow[];
  const recordRows = (listRes?.results ?? []) as DebtRecordRow[];
  const { summary, people } = buildDebtSummaryFromAggRows(aggRows);
  return { ...summary, people, records: recordRows.map(debtRowToDTO) };
}

export async function getDebtRecord(db: D1Database, id: string): Promise<DebtRecordDTO | null> {
  const r = await db.prepare('SELECT * FROM debt_records WHERE id = ?').bind(id).first<DebtRecordRow>();
  return r ? debtRowToDTO(r) : null;
}

export async function insertDebtRecord(db: D1Database, rec: NewDebtRecord): Promise<DebtRecordDTO> {
  const now = nowIso();
  const row = await db
    .prepare(
      `INSERT INTO debt_records (id, person, direction, amount_cents, currency, occurred_at, payment, remark, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
       RETURNING *`,
    )
    .bind(rec.id, rec.person, rec.direction, rec.amountCents, rec.currency, rec.occurredAt, rec.payment, rec.remark, now)
    .first<DebtRecordRow>();
  if (!row) throw new Error('借还记录写入失败');
  return debtRowToDTO(row);
}

const UPDATE_COLUMNS: Record<string, string> = {
  person: 'person',
  direction: 'direction',
  amountCents: 'amount_cents',
  currency: 'currency',
  occurredAt: 'occurred_at',
  payment: 'payment',
  remark: 'remark',
};

export async function updateDebtRecord(
  db: D1Database,
  id: string,
  patch: Partial<NewDebtRecord>,
): Promise<DebtRecordDTO | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [k, col] of Object.entries(UPDATE_COLUMNS)) {
    const v = (patch as Record<string, unknown>)[k];
    if (v === undefined) continue;
    sets.push(`${col} = ?`);
    values.push(v);
  }
  sets.push('updated_at = ?');
  values.push(nowIso());
  const row = await db
    .prepare(`UPDATE debt_records SET ${sets.join(', ')} WHERE id = ? RETURNING *`)
    .bind(...values, id)
    .first<DebtRecordRow>();
  return row ? debtRowToDTO(row) : null;
}

export async function deleteDebtRecord(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare('DELETE FROM debt_records WHERE id = ?').bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}
