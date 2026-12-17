// src/components/admin/BehindCard.jsx — unpaid rows from rounds that already paid out.
// Without this, a missed payment drops off Today as soon as the next round starts.
import { formatMoney } from '../../utils/money'
import { avatarColor, initials } from '../../utils/presentation'
import { buildNudgeSmsUrl, isValidUsPhone } from '../../utils/messaging'

const focus = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-mint'
const chip = `shrink-0 inline-flex items-center justify-center min-h-11 px-2.5 rounded-xl text-sm font-semibold ${focus}`

export default function BehindCard({ t, owed, zelle, readOnly, onTogglePaid }) {
  if (!owed.length) return null
  return (
    <section className="bg-panel rounded-3xl border border-amberwarm/30 px-4 pt-4 pb-2" aria-labelledby="behind-title">
      <h2 id="behind-title" className="text-base font-bold text-amberwarm">{t.behindTitle(owed.length)}</h2>
      <ul className="mt-2" aria-label={t.behindTitle(owed.length)}>
        {owed.map(item => {
          const nudge = !readOnly && isValidUsPhone(item.phone)
            ? buildNudgeSmsUrl(item.phone, { name: item.name, amount: item.amount, zelle, collectDate: item.collectDate })
            : null
          return (
            <li key={`${item.round}-${item.slot}`} className="flex flex-wrap items-center gap-1.5 border-t border-white/5 first:border-t-0 py-2">
              <span className="flex items-center gap-2.5 min-w-[5.5rem] flex-1 min-h-11">
                <span
                  className="w-9 h-9 rounded-full text-xs font-bold text-white flex items-center justify-center shrink-0"
                  style={{ backgroundColor: avatarColor(item.name) }}
                  aria-hidden="true"
                >
                  {initials(item.name)}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-[15px] font-semibold text-stone-50">{item.name}</span>
                  <span className="block text-xs text-stone-400">{t.behindRow(item.round, formatMoney(item.amount))}</span>
                </span>
              </span>
              {nudge && (
                <a href={nudge} aria-label={t.nudgeRound(item.name, item.round)} className={`${chip} border border-white/15 text-stone-50`}>
                  Nudge
                </a>
              )}
              {!readOnly && (
                <button
                  type="button"
                  onClick={() => onTogglePaid?.(item)}
                  aria-label={t.markPaidRound(item.name, item.round)}
                  className={`${chip} bg-mint/15 text-mint`}
                >
                  {t.markPaid}
                </button>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
