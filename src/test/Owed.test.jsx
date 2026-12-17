import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { installFakeSupabase, seedCycle } from './fakeSupabase'
import { StoreProvider, useStore } from '../context/StoreContext'
import AdminDashboard from '../components/admin/AdminDashboard'

vi.mock('../lib/supabase', async () => (await import('./fakeSupabase')).mockModule())

const NAMES = ['Ada', 'Bea', 'Cal', 'Dee', 'Eve', 'Fay', 'Gus', 'Hal', 'Ian', 'Jan', 'Kay', 'Lee']
let fake

function Loaded() {
  const { store } = useStore()
  return store ? <AdminDashboard email="admin@example.com" /> : null
}

const round = n => fake.tables.rounds.find(r => r.round_number === n)
const member = name => fake.tables.members.find(m => m.display_first_name === name)
const payment = (n, name) => fake.tables.payments.find(p => p.round_id === round(n).id && p.member_id === member(name).id)

// Round 6 payout day. Everyone paid rounds 1–6 except Bea in round 5, and round 5 was paid out.
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date('2026-08-22T09:00:00') })
  fake = installFakeSupabase({ db: seedCycle({ names: NAMES, contribution: 200 }) })
  for (const p of fake.tables.payments) {
    const n = fake.tables.rounds.find(r => r.id === p.round_id).round_number
    if (n <= 6) Object.assign(p, { paid_at: '2026-08-07T12:00:00Z', source: 'manual' })
  }
  Object.assign(payment(5, 'Bea'), { paid_at: null, source: null })
  round(5).payout_sent = true
})
afterEach(() => vi.useRealTimers())

describe('a payment missed in an earlier round', () => {
  it('stays on Today under "Behind" and in the tab badge after the next round starts', async () => {
    render(<StoreProvider><Loaded /></StoreProvider>)
    expect(await screen.findByText('Everyone has paid this round')).toBeTruthy()
    const behind = screen.getByRole('region', { name: 'Behind from earlier rounds · 1' })
    expect(within(behind).getByText('Bea')).toBeTruthy()
    expect(within(behind).getByText('Round 5 · $200')).toBeTruthy()
    const nudge = within(behind).getByRole('link', { name: 'Nudge Bea about round 5' })
    expect(decodeURIComponent(nudge.getAttribute('href'))).toMatch(/collection was on Friday, Aug 7\. Please send \$200/)
    expect(screen.getByRole('button', { name: /Today/ }).textContent).toBe('1Today')
  })

  it('Mark paid saves round 5, not the current round, and the card goes away', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<StoreProvider><Loaded /></StoreProvider>)
    await user.click(await screen.findByRole('button', { name: 'Mark Bea paid for round 5' }))
    expect(payment(5, 'Bea').paid_at).not.toBeNull()
    expect(screen.queryByRole('region', { name: /Behind from earlier rounds/ })).toBeNull()
  })

  it('shows on the Schedule row instead of "Paid out ✓"', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<StoreProvider><Loaded /></StoreProvider>)
    await user.click(await screen.findByRole('button', { name: 'Schedule' }))
    const rows = within(screen.getByRole('list', { name: 'Rounds' })).getAllByRole('button')
    expect(rows[4].textContent).toMatch(/1 unpaid$/)
    expect(rows[3].textContent).toMatch(/12\/12 paid$/)
  })

  it('is not listed on an archived cycle as something to act on', async () => {
    fake.tables.cycles[0].status = 'archived'
    render(<StoreProvider><Loaded /></StoreProvider>)
    const behind = await screen.findByRole('region', { name: 'Behind from earlier rounds · 1' })
    expect(within(behind).queryByRole('button')).toBeNull()
    expect(within(behind).queryByRole('link')).toBeNull()
  })
})
