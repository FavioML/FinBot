// Proyección de egresos (caja saliente) para la página de costos admin. Puro y sin I/O: dados los
// costos activos y el día de hoy, calcula los cobros que caen en un horizonte (30/60/90 días),
// iterando la frecuencia. Es proyección de EGRESOS, distinto del P&L (que es caja realizada).

import type { AdminCostFrequency } from './types-admin';

/**
 * Cada cuántos meses se repite un costo; null = no se repite (one_time). Es la ÚNICA tabla de la
 * webapp que traduce la frecuencia a meses: la proyección, el marcar-pagado, el costo mensual del
 * panel y el de economics leen de acá. El backend tiene su espejo en `lib/cost-reminders.js`.
 */
export const MESES_POR_FRECUENCIA: Record<AdminCostFrequency, number | null> = {
  monthly: 1,
  bimonthly: 2,
  yearly: 12,
  one_time: null,
};

export interface ProjectionCost {
  label: string;
  amount_pen: number;
  currency: 'PEN' | 'USD';
  amount_original: number | null;
  frequency: AdminCostFrequency;
  next_due_date: string | null;
  active: boolean;
}

export interface Outflow {
  date: string; // YYYY-MM-DD
  label: string;
  amount_pen: number;
  currency: 'PEN' | 'USD';
  amount_original: number | null;
  overdue: boolean; // el cobro ya venció y sigue pendiente
}

/** Suma meses a una fecha ISO clampeando fin de mes (31 ene + 1 = 28 feb). */
function addMonthsIso(iso: string, months: number): string {
  const d = new Date(iso + 'T00:00:00Z');
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(y, m + months, day));
  if (target.getUTCDate() !== day) target.setUTCDate(0); // desbordó → último día del mes destino
  return target.toISOString().slice(0, 10);
}

/** Suma días a una fecha ISO. */
function addDaysIso(iso: string, days: number): string {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Proyecta los egresos de costos activos dentro de [hoy .. hoy+horizonDays].
 * Incluye ocurrencias vencidas que siguen pendientes (marcadas overdue) porque son plata que igual
 * debes pagar. Los recurrentes generan varias ocurrencias; one_time genera a lo más una.
 * @param costs costos (se ignoran inactivos y sin next_due_date)
 * @param todayIso 'YYYY-MM-DD'
 * @param horizonDays ventana en días (ej. 90)
 */
export function projectOutflows(
  costs: ProjectionCost[],
  todayIso: string,
  horizonDays: number,
): Outflow[] {
  const horizonEnd = addDaysIso(todayIso, horizonDays);
  const out: Outflow[] = [];

  for (const c of costs || []) {
    if (!c.active || !c.next_due_date) continue;
    let occ = c.next_due_date;
    let guard = 0;
    while (occ <= horizonEnd && guard < 500) {
      out.push({
        date: occ,
        label: c.label,
        amount_pen: Number(c.amount_pen) || 0,
        currency: c.currency,
        amount_original: c.amount_original != null ? Number(c.amount_original) : null,
        overdue: occ < todayIso,
      });
      const meses = MESES_POR_FRECUENCIA[c.frequency];
      if (!meses) break; // one_time
      occ = addMonthsIso(occ, meses);
      guard++;
    }
  }

  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** Suma en PEN de los egresos con fecha dentro de [hoy .. hoy+days]. */
export function sumWithinDays(outflows: Outflow[], todayIso: string, days: number): number {
  const end = addDaysIso(todayIso, days);
  const total = outflows.reduce((acc, o) => (o.date <= end ? acc + o.amount_pen : acc), 0);
  return Math.round(total * 100) / 100;
}

/**
 * Fecha con la que se registra un pago que se marca a mano. Un pago pertenece al PERÍODO que
 * vencía, no al día en que uno se acuerda de darle check: el P&L agrupa `paid_history` por mes
 * Lima, así que marcar en octubre el recibo del 15-sep con la fecha de hoy deja septiembre sin
 * costo y octubre con dos. Si la fecha todavía no venció (pago adelantado) el período correcto sí
 * es hoy, y un costo sin próxima fecha tampoco tiene período al que atribuirlo.
 */
export function paidAtForPeriod(nextDueDate: string | null, todayIso: string): string {
  if (nextDueDate && nextDueDate < todayIso) return nextDueDate;
  return todayIso;
}
